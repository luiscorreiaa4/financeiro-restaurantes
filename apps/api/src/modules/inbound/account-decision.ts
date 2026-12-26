import {
  accessibleUnitIds,
  type CitedReference,
  type ClaimedInboundMessage,
  canUseChannel,
  resolveCitedPlace,
  resolveSender,
  type SenderDirectory,
  type SenderMembership,
  type SenderResolution,
  type TenantConversationRepo,
} from "@app/core";

/**
 * Acesso à empresa da mensagem citada: o mesmo vínculo na chegada e agora (os dois já passados
 * pelo `resolveSender`) e, numa proativa, também quando ela saiu.
 */
async function canUseReference(
  conversation: TenantConversationRepo,
  reference: CitedReference,
  historical: readonly SenderMembership[],
  live: readonly SenderMembership[],
): Promise<boolean> {
  const { tenantId, proactiveMessageId } = reference;
  if (tenantId === null) return true;
  const then = historical.find((m) => m.tenantId === tenantId);
  const now = live.find((m) => m.tenantId === tenantId);
  if (!then || !now || then.membershipId !== now.membershipId || then.userId !== now.userId)
    return false;
  if (proactiveMessageId === null) return true;
  const sent = await conversation.membershipFactsWhenSent(tenantId, now.userId, proactiveMessageId);
  return sent.some((m) => m.membershipId === now.membershipId && canUseChannel(m));
}

/** O histórico decide o destino. Só o vínculo atual pode fornecer autoridade. */
export async function resolveInboundSender(
  directory: SenderDirectory,
  conversation: TenantConversationRepo,
  message: ClaimedInboundMessage,
  candidates: readonly string[],
): Promise<
  | (SenderResolution & {
      readonly businessUnitIds?: readonly string[];
      /** Unidades que a pessoa acessava na chegada e que já estavam inativas. */
      readonly inactiveUnitIds?: readonly string[];
      /** Texto ambíguo numa mensagem já atribuída: o destino fica, quem chama recusa. */
      readonly ambiguous?: boolean;
    })
  /** O texto aponta para mais de uma empresa: a mensagem não é atribuída a nenhuma (RF11.R5). */
  | { readonly kind: "ambiguous" }
> {
  const unknown = { kind: "unknown" } as const;
  const ambiguous = { kind: "ambiguous" } as const;
  // Destino já atribuído não volta a ser decidido.
  const undetermined = !message.routedMembershipId && !message.tenantId;
  const current = await directory.findMemberships(candidates);
  if (
    !message.arrivalUserId ||
    current.some((m) => m.userId !== message.arrivalUserId) ||
    message.processingCode === "InboundUnknown"
  )
    return unknown;
  const { memberships, reference } = await directory.atArrival(message);
  const replyTenantId = reference?.choosesCompany ? reference.tenantId : null;
  // Sem o texto: a citação é decidida abaixo, sobre todas as unidades daquele momento.
  const historical = resolveSender(memberships);
  const live = resolveSender(current);
  if (historical.kind === "unknown" || live.kind === "unknown") return unknown;
  // Recusada sem destino: vale mesmo que o nome tenha deixado de repetir.
  if (undetermined && message.writeBlocked) return ambiguous;
  // Conferido antes da primeira atribuição; depois dela o destino é imutável e vale o vínculo atual.
  if (
    reference &&
    !message.routedMembershipId &&
    !(await canUseReference(
      conversation,
      reference,
      historical.activeMemberships,
      live.activeMemberships,
    ))
  )
    return unknown;
  const unitsThen = (m: SenderMembership) =>
    conversation.unitsAtArrival({
      tenantId: m.tenantId,
      membershipId: m.membershipId,
      receivedAt: message.receivedAt,
      arrivalSnapshot: message.arrivalSnapshot ?? null,
    });
  const citation =
    message.type === "text" && message.text
      ? await citedAtArrival(
          message.text,
          historical.activeMemberships.filter(
            (m) => !replyTenantId || m.tenantId === replyTenantId,
          ),
          historical.sender.membershipId,
          unitsThen,
        )
      : ({ kind: "none" } as const);
  if (citation.kind === "ambiguous" && undetermined) return ambiguous;
  const cited = citation.kind === "cited" ? citation : null;
  const chosen = message.routedMembershipId
    ? historical.activeMemberships.find((m) => m.membershipId === message.routedMembershipId)
    : replyTenantId
      ? historical.activeMemberships.find((m) => m.tenantId === replyTenantId)
      : (historical.activeMemberships.find(
          (m) => m.membershipId === cited?.membership.membershipId,
        ) ?? historical.sender);
  if (
    !chosen ||
    (message.tenantId && message.tenantId !== chosen.tenantId) ||
    (message.userId && message.userId !== chosen.userId) ||
    (message.routedMembershipId && message.routedMembershipId !== chosen.membershipId)
  )
    return unknown;
  const sender = live.activeMemberships.find(
    (m) =>
      m.membershipId === chosen.membershipId &&
      m.tenantId === chosen.tenantId &&
      m.userId === chosen.userId,
  );
  if (!sender) return unknown;
  const single = resolveSender([chosen]);
  if (single.kind === "unknown") return unknown;
  const inactiveThen = (await unitsThen(chosen)).filter(
    (unit) => unit.status !== "active" && (chosen.allUnits || unit.linked),
  );
  // Na resposta citada a empresa já está dada; do texto só vale a unidade inativa (RF04.CA03).
  const citedUnitId =
    cited?.membership.membershipId === chosen.membershipId &&
    (!replyTenantId || inactiveThen.some((unit) => unit.id === cited.unitId))
      ? cited.unitId
      : null;
  const liveIds = accessibleUnitIds(sender);
  const businessUnitIds = accessibleUnitIds(chosen).filter((id) => liveIds.includes(id));
  // A padrão inativa na chegada continua sendo o destino, para o aviso, mesmo se reativada. A que
  // a pessoa não acessava naquele momento nunca vira destino por concessão posterior.
  const inactiveDefault = inactiveThen.find((unit) => unit.id === chosen.defaultUnitId);
  const defaultUnitId = citedUnitId ?? inactiveDefault?.id ?? single.defaultUnitId;
  if (defaultUnitId && !liveIds.includes(defaultUnitId)) return unknown;
  return {
    ...historical,
    ambiguous: citation.kind === "ambiguous" || message.processingCode === "InboundAmbiguous",
    sender,
    citedUnitId,
    defaultUnitId,
    businessUnitIds,
    inactiveUnitIds: inactiveThen.map((unit) => unit.id).filter((id) => liveIds.includes(id)),
    activeMemberships: live.activeMemberships,
  };
}

/** Citação sobre as empresas da chegada, com as unidades inativas que cada vínculo alcançava. */
async function citedAtArrival(
  text: string,
  memberships: readonly SenderMembership[],
  currentId: string,
  unitsThen: (m: SenderMembership) => ReturnType<TenantConversationRepo["unitsAtArrival"]>,
) {
  const candidates = await Promise.all(
    memberships.map(async (membership) => {
      // O retrato de chegada do vínculo só lista as ativas; as inativas saem do histórico.
      const inactive = (await unitsThen(membership)).filter((unit) => unit.status !== "active");
      return {
        ...membership,
        tenantUnits: [...membership.tenantUnits, ...inactive],
        unitIds: [
          ...membership.unitIds,
          ...inactive.filter((unit) => unit.linked).map((unit) => unit.id),
        ],
      };
    }),
  );
  const current = candidates.find((m) => m.membershipId === currentId) ?? candidates[0];
  return current ? resolveCitedPlace(text, candidates, current) : ({ kind: "none" } as const);
}

/** Mesma política no primeiro processamento e na verificação antes da saída. */
export function decideInboundAccount(
  message: ClaimedInboundMessage,
  sender: SenderMembership,
  clock: { now(): Date },
  conversation: TenantConversationRepo,
) {
  return conversation.decideInboundAccount(message, sender, clock);
}
