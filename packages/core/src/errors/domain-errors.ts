import type { Err } from "./result";
import { err } from "./result";

/**
 * Erros de domínio nomeados. Cada um tem um `code` estável; a mensagem em pt-BR
 * para o usuário é escrita fora do core (mapeamento `code` → texto).
 * Exceções ficam reservadas para falhas de infraestrutura.
 */
export type DomainError =
  | { readonly code: "AmountMissing" }
  | { readonly code: "AmountNotPositive" }
  | { readonly code: "InvalidAmount"; readonly value: number }
  | { readonly code: "MoneyOverflow" }
  | { readonly code: "InvalidFeeRate"; readonly value: number }
  | { readonly code: "FeeExceedsAmount"; readonly feeCents: number; readonly amountCents: number }
  | {
      readonly code: "AmountInconsistent";
      readonly computedCents: number;
      readonly statedCents: number;
    }
  | { readonly code: "InvalidQuantity"; readonly value: number }
  | {
      readonly code: "InvalidBusinessDate";
      readonly value: string;
      /** Qual data do painel é inválida; ausente fora da criação pelo painel. */
      readonly field?: "occurredOn" | "paidOn";
    }
  | { readonly code: "InvalidId"; readonly value: string }
  | { readonly code: "OriginMissing" }
  | { readonly code: "EntryDeleted" }
  | { readonly code: "EntryAlreadyDeleted" }
  | { readonly code: "EntryNotDeleted" }
  | { readonly code: "NothingToChange" }
  | { readonly code: "DateTooFarAhead"; readonly maxDate: string }
  | { readonly code: "QuantityRequired" }
  | { readonly code: "CategoryTypeMismatch"; readonly categoryId: string }
  | { readonly code: "DescriptionEmpty" }
  | {
      readonly code: "UnknownReference";
      readonly field: "category" | "supplier" | "payment_method" | "sales_channel" | "unit";
    }
  | { readonly code: "PermissionDenied"; readonly role: string; readonly action: string }
  | {
      readonly code: "InvalidPermission";
      readonly role: string;
      readonly permission: string;
    }
  | { readonly code: "DefaultUnitOutsideAccess"; readonly unitId: string }
  | { readonly code: "DefaultUnitRequired" }
  | { readonly code: "NoUnitAccess" }
  | { readonly code: "UnitOutsideTenant"; readonly unitId: string }
  | { readonly code: "OwnerNeedsAllUnits" }
  | { readonly code: "AccountantNeedsAllUnits" }
  | { readonly code: "EmailRequiredForPanel" }
  | { readonly code: "PhoneRequired" }
  | { readonly code: "LastActiveOwner" }
  | { readonly code: "TaxRuleNotFound"; readonly regime: string; readonly month: string }
  | { readonly code: "TaxParamMissing"; readonly param: string }
  | {
      readonly code: "TaxSettingsInvalid";
      readonly reason: "regime_required" | "params_missing" | "valid_from_invalid";
      readonly missing?: readonly string[];
    }
  | { readonly code: "InvalidOrders"; readonly value: number }
  | { readonly code: "SalesChannelRequired" }
  | { readonly code: "InvalidDeleteReason" }
  | {
      readonly code: "InvalidUnit";
      readonly field: "name" | "aliases" | "cnpj" | "city" | "uf" | "timezone";
      readonly reason: "invalid" | "duplicate" | "too_many" | "required";
    }
  | {
      readonly code: "InvalidCategory";
      readonly field: "name" | "parent" | "nature" | "supportWords";
      readonly reason:
        | "invalid"
        | "duplicate"
        | "too_many"
        | "too_deep"
        | "not_system"
        | "inactive";
    }
  | { readonly code: "ParentChangeForbidden" }
  | { readonly code: "SystemCategoryReadOnly" }
  | { readonly code: "NatureOnlyForExpense" }
  | { readonly code: "SensitiveLocked" }
  | { readonly code: "InvalidDocument" }
  | { readonly code: "DocumentTaken"; readonly conflictId: string }
  | { readonly code: "AliasesOverflow"; readonly max: number }
  | { readonly code: "DocumentConflict" }
  | { readonly code: "SameSupplier" }
  | { readonly code: "AlreadyMerged" }
  | { readonly code: "LastActiveUnit" }
  | { readonly code: "InvalidName"; readonly min: number; readonly max: number }
  | { readonly code: "AliasesTooMany"; readonly max: number }
  | { readonly code: "AliasTooLong"; readonly maxLength: number }
  | { readonly code: "NameTaken"; readonly conflictId: string }
  | { readonly code: "DefaultCardType" }
  | { readonly code: "DefaultCardInactive" }
  | { readonly code: "SystemCatalogReadOnly" }
  | { readonly code: "ChannelIsUnitDefault" }
  | { readonly code: "UnitInactive"; readonly unitId: string }
  | { readonly code: "PayrollNoticeNotAccepted" }
  | { readonly code: "InvalidAccountingOffice" }
  | { readonly code: "InvalidCrc" }
  | { readonly code: "InvalidPhone"; readonly reason: "empty" | "length" | "area_code" | "number" }
  | { readonly code: "InvalidEmail"; readonly field: "email" }
  | { readonly code: "ProductNumber" }
  | { readonly code: "ForeignPhone" }
  | { readonly code: "DuplicateMessage"; readonly waMessageId: string }
  | { readonly code: "ExtractionInvalid"; readonly detail: string }
  | { readonly code: "LlmRefused" }
  | { readonly code: "MediaUnavailable"; readonly detail: string }
  | { readonly code: "SendFailed"; readonly detail: string }
  | { readonly code: "InvalidTrialExtension"; readonly days: number };

export type DomainErrorCode = DomainError["code"];

type ErrorOf<C extends DomainErrorCode> = Extract<DomainError, { code: C }>;

/** Atalho: `fail("AmountMissing")` ou `fail("InvalidAmount", { value })`. */
export function fail<C extends DomainErrorCode>(
  code: C,
  ...detail: keyof Omit<ErrorOf<C>, "code"> extends never ? [] : [Omit<ErrorOf<C>, "code">]
): Err<ErrorOf<C>> {
  return err({ code, ...(detail[0] ?? {}) } as ErrorOf<C>);
}
