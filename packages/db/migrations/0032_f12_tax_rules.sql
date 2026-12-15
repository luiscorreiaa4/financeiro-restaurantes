-- F12b: regras provisórias do imposto estimado (RF39, DD-05, DD-52). [PROVISÓRIO – P16]
-- `tax_rules` é global e o papel `app` só lê (0010). Esta migration é a fonte única dos valores.
-- Regra nunca é editada: mudança futura entra como migration nova com linhas novas (RF39.R4).
-- Valores em centavos e em pontos-base (bp). CBS e IBS ficam fora (P17).
--
-- Fontes e situação da conferência (14/12/2026):
-- * MEI 2026, DAS de comércio/indústria R$ 82,05 (INSS 5% de R$ 1.621 = R$ 81,05 + ICMS R$ 1):
--   https://www8.receita.fazenda.gov.br/simplesnacional/Noticias/NoticiaCompleta.aspx?id=c3b2044c-ff97-432a-b33c-ecf2a3df6dc3
--   CONFIRMADO na Receita. Restaurante com ICMS: a atividade não foi confirmada em fonte oficial.
-- * MEI 2025, R$ 76,90 (salário mínimo R$ 1.518, https://www.planalto.gov.br/ccivil_03/_ato2023-2024/2024/decreto/d12342.htm):
--   o salário mínimo é oficial; o total por atividade vem de prefeituras, sem URL única (fonte secundária).
--   [PROVISÓRIO – P16] o total de 2025.
-- * MEI 2027 fica sem regra de propósito: o mês vira "sem regra de cálculo" na tela, nunca zero.
--   Entra migration nova quando o salário mínimo de 2027 for publicado.
-- * Simples Nacional, Anexo I (LC 123/2006, redação da LC 155/2016), 2025 e 2026:
--   https://www2.camara.leg.br/legin/fed/leicom/2006/leicomplementar-123-14-dezembro-2006-548099-normaatualizada-pl.pdf
--   Tabela CONFIRMADA. [PROVISÓRIO – P16] O enquadramento de restaurante (CNAE 5611-2/01) no Anexo I
--   (art. 25, §1º, I da Res. CGSN 140/2018, revenda de mercadorias) só está em fonte secundária:
--   https://contabileasy.com.br/simples-nacional-restaurante-anexo-i-ou-iii/ (a conferir com o contador).
-- * Simples 2027 e 2028: 6ª faixa a 18,90% (LC 214/2025, Anexo XVIII), CONFIRMADO:
--   https://legis.senado.leg.br/norma/40180341/publicacao/40181079
--   A partir de 2029 a 6ª faixa volta a 19,00%; entra por migration nova quando chegar a hora.
-- * Lucro Presumido (https://www.planalto.gov.br/ccivil_03/leis/l9249.htm):
--   - Lido na lei: percentuais gerais de presunção de 8% (IRPJ, art. 15) e 12% (CSLL, art. 20) e IRPJ de 15% (art. 3º).
--   - [PROVISÓRIO – P16] Enquadramento de restaurante nessas presunções: NÃO CONFIRMADO (só por exclusão do art. 15, §1º).
--   - [PROVISÓRIO – P16] CSLL 9%, PIS 0,65% e COFINS 3,00% cumulativos (Leis 7.689/1988, 9.718/1998 e
--     10.833/2003): NÃO CONFIRMADOS em texto oficial.
--   Fora do cálculo: adicional de 10% do IRPJ, acréscimo de presunção sobre a receita acima de R$ 5 mi
--   (LC 224/2025 e LC 239/2026), ICMS e ISS.
-- * Lucro Real: [PROVISÓRIO – P16] PIS 1,65% + COFINS 7,60% = 9,25% não cumulativos (Leis 10.637/2002 e
--   10.833/2003): NÃO CONFIRMADO. A LC 214/2025 altera essas leis a partir de 2027 (as regras do Presumido e do
--   Real seguem sem fim de vigência; o Matheus decide em P16/P17). IRPJ e CSLL do Real dependem do lucro real
--   e ficam fora.
INSERT INTO "tax_rules" ("id", "regime", "valid_from", "valid_to", "components")
SELECT
	encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid()) placing substring(int8send((extract(epoch from clock_timestamp()) * 1000)::bigint) from 3) from 1 for 6), 52, 1), 53, 1), 'hex')::uuid,
	v."regime", v."valid_from"::date, v."valid_to"::date, v."components"::jsonb
FROM (VALUES
	('mei', '2025-01-01', '2025-12-31',
		'[{"label":"DAS","formula":{"kind":"fixed_monthly","amountCents":7690}}]'),
	('mei', '2026-01-01', '2026-12-31',
		'[{"label":"DAS","formula":{"kind":"fixed_monthly","amountCents":8205}}]'),
	('simples_nacional', '2025-01-01', '2026-12-31',
		'[{"label":"Simples Nacional (Anexo I)","formula":{"kind":"simples_brackets","brackets":[
			{"upToCents":18000000,"nominalBp":400,"deductionCents":0},
			{"upToCents":36000000,"nominalBp":730,"deductionCents":594000},
			{"upToCents":72000000,"nominalBp":950,"deductionCents":1386000},
			{"upToCents":180000000,"nominalBp":1070,"deductionCents":2250000},
			{"upToCents":360000000,"nominalBp":1430,"deductionCents":8730000},
			{"upToCents":480000000,"nominalBp":1900,"deductionCents":37800000}]}}]'),
	('simples_nacional', '2027-01-01', '2028-12-31',
		'[{"label":"Simples Nacional (Anexo I)","formula":{"kind":"simples_brackets","brackets":[
			{"upToCents":18000000,"nominalBp":400,"deductionCents":0},
			{"upToCents":36000000,"nominalBp":730,"deductionCents":594000},
			{"upToCents":72000000,"nominalBp":950,"deductionCents":1386000},
			{"upToCents":180000000,"nominalBp":1070,"deductionCents":2250000},
			{"upToCents":360000000,"nominalBp":1430,"deductionCents":8730000},
			{"upToCents":480000000,"nominalBp":1890,"deductionCents":37800000}]}}]'),
	('lucro_presumido', '2025-01-01', NULL,
		'[{"label":"PIS","formula":{"kind":"percent_of_revenue","rateBp":65}},
		  {"label":"COFINS","formula":{"kind":"percent_of_revenue","rateBp":300}},
		  {"label":"IRPJ","formula":{"kind":"presumed_profit","presumptionBp":800,"rateBp":1500}},
		  {"label":"CSLL","formula":{"kind":"presumed_profit","presumptionBp":1200,"rateBp":900}}]'),
	('lucro_real', '2025-01-01', NULL,
		'[{"label":"PIS e COFINS (não cumulativos)","formula":{"kind":"revenue_minus_credits","rateBp":925}}]')
) AS v("regime", "valid_from", "valid_to", "components");
