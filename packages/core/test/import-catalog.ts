import type { CatalogSnapshot } from "../src/entry/catalog";

const method = { aliases: [], isDefaultCard: false, feePercentBp: 0, feeFixedCents: 0 } as const;
const channel = { aliases: [], feePercentBp: 0 } as const;

/** Cadastro usado só pelos testes da importação. */
export const catalog: CatalogSnapshot = {
  categories: [
    { id: "cat-vendas", name: "Vendas", kind: "revenue" },
    { id: "cat-insumos", name: "Insumos", kind: "expense" },
    { id: "cat-carnes", name: "Carnes", kind: "expense", parentId: "cat-insumos" },
    { id: "cat-forno", name: "Equipamentos", kind: "investment" },
    { id: "cat-velha", name: "Antiga", kind: "expense", status: "inactive" },
  ],
  suppliers: [{ id: "forn-1", name: "Atacadão", aliases: ["atacado"], document: null }],
  paymentMethods: [
    { ...method, id: "nao-informada", name: "Não informada", type: "other", status: "active" },
    { ...method, id: "pix", name: "Pix", type: "pix", status: "active" },
    {
      ...method,
      id: "credito",
      name: "Crédito",
      type: "credit",
      status: "active",
      isDefaultCard: true,
      feePercentBp: 320,
      feeFixedCents: 40,
    },
  ],
  salesChannels: [
    { ...channel, id: "salao", name: "Salão", type: "dine_in", status: "active" },
    { ...channel, id: "ifood", name: "iFood", type: "app", status: "active", feePercentBp: 2300 },
    { ...channel, id: "sem", name: "Não informado", type: "other", status: "active" },
  ],
  units: [
    {
      id: "u1",
      name: "Centro",
      aliases: [],
      status: "active",
      defaultSalesChannelId: "salao",
      cnpj: null,
    },
  ],
  tenantCnpj: null,
};
