"use strict";
/*
 * Conferência com o extrato da conta corrente.
 *
 * Metade do consumo sai por pix e débito, e só existe no app se ele digitar.
 * O que escapa só aparecia na conferência de domingo, com o extrato na mão.
 * Isto responde "saiu dinheiro que não está lançado?" — e nada além disso:
 * o extrato não é razão, não soma em saldo, fatura, projeção nem contador.
 *
 * O erro que mais custa aqui é o falso positivo. Avisar sobre um gasto já
 * lançado ensina a ignorar o aviso, e aí o aviso que importa passa junto.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");

function estado(tx) {
  return {
    v: 1, rev: 1, sample: false,
    accounts: [
      { id: "cc", nome: "Conta corrente", saldoInicial: 0, cor: "#1F7A78" },
      { id: "nubank", nome: "Nubank", saldoInicial: 0, cor: "#820AD1" }
    ],
    categories: [{ id: "out", nome: "Outras", tipo: "d" }],
    tx: tx || []
  };
}
const lanc = o => Object.assign({ id: "m" + Math.random(), data: "2026-12-10",
  desc: "Gasto", valor: 5000, tipo: "d", cat: "out", conta: "cc", ok: true }, o);
const ex = o => Core.mapExtratoLinha(Object.assign({ transaction_id: "t" + Math.random(),
  date: "2026-12-10", description: "Pix enviado", amount_cents: 5000, tipo: "d" }, o));

const DE = "2026-12-01", ATE = "2026-12-31";

test("o que saiu da conta e não está lançado aparece", () => {
  const S = estado([lanc({ data: "2026-12-08", valor: 29500, desc: "Weed" })]);
  const extrato = [
    ex({ date: "2026-12-08", amount_cents: 29500 }),
    ex({ date: "2026-12-11", amount_cents: 15000, description: "Pix enviado - BAR" })
  ];
  const falta = Core.naoLancados(S, extrato, DE, ATE);
  assert.equal(falta.length, 1);
  assert.equal(falta[0].valor, 15000);
  assert.equal(falta[0].desc, "Pix enviado - BAR");
});

test("casa pelo valor, não pela descrição", () => {
  /* O banco diz "Pix enviado - FULANO DE TAL" onde ele escreveu "Weed".
     Exigir descrição parecida acusaria todo lançamento dele. */
  const S = estado([lanc({ data: "2026-12-08", valor: 29500, desc: "Weed" })]);
  const extrato = [ex({ date: "2026-12-08", amount_cents: 29500,
    description: "Pix enviado - JOSE DA SILVA 123" })];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("tolera cinco dias de diferença entre o gasto e o lançamento", () => {
  /* Cinco e não três porque a fatura paga em 18/12 estava lançada em 22/12,
     e um dia de folga a menos a deixava de fora. */
  const S = estado([lanc({ data: "2026-12-15", valor: 15000 })]);
  assert.deepEqual(Core.naoLancados(S, [ex({ date: "2026-12-10", amount_cents: 15000 })], DE, ATE), [],
    "cinco dias ainda casa");
  assert.equal(Core.naoLancados(S, [ex({ date: "2026-12-09", amount_cents: 15000 })], DE, ATE).length, 1,
    "seis já não");
});

test("um real de folga no valor, para a conta fixa digitada redonda", () => {
  /* Luz R$ 110,00 lançada contra R$ 109,66 cobrados; AP R$ 1.860,00 contra
     R$ 1.860,19; Santander R$ 5.632,00 contra R$ 5.631,99. Três avisos
     falsos por 54 centavos somados. */
  const S = estado([
    lanc({ data: "2026-12-18", valor: 11000, desc: "Luz", rep: "m" }),
    lanc({ data: "2026-12-20", valor: 186000, desc: "AP", rep: "m" })
  ]);
  const extrato = [
    ex({ date: "2026-12-18", amount_cents: 10966, description: "ELETROPAULO" }),
    ex({ date: "2026-12-18", amount_cents: 186019, description: "GCI CAIXA" })
  ];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("mais de um real de diferença continua sendo aviso", () => {
  /* O contrapeso: a folga é para arredondamento, não para esconder gasto.
     Weed de R$ 295 lançado não cobre um pix de R$ 300 à psiquiatra. */
  const S = estado([lanc({ data: "2026-12-08", valor: 29500, desc: "Weed" })]);
  const extrato = [ex({ date: "2026-12-09", amount_cents: 30000,
    description: "Pix - LUZ PSIQUIATRIA" })];
  assert.equal(Core.naoLancados(S, extrato, DE, ATE).length, 1);
});

test("pix no crédito não é saída da conta", () => {
  /* O Nubank registra a transferência enviada e, no mesmo dia e valor, um
     "Valor adicionado na conta por cartão de crédito". O dinheiro veio do
     cartão e já vai cobrado na fatura: pedir que ele lance de novo dobraria
     o gasto se ele obedecesse. */
  const S = estado([]);
  const extrato = [
    ex({ date: "2026-12-18", amount_cents: 6140, description: "Transferência enviada|99 TECNOLOGIA" }),
    ex({ date: "2026-12-18", amount_cents: 6140, tipo: "r",
      description: "Valor adicionado na conta por cartão de crédito" })
  ];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("saída sem crédito que a cubra continua valendo", () => {
  /* O crédito só anula a saída do MESMO dia e valor. Um crédito qualquer na
     conta não transforma todo gasto em pix no crédito. */
  const S = estado([]);
  const extrato = [
    ex({ date: "2026-12-18", amount_cents: 6140, description: "Pix - BAR" }),
    ex({ date: "2026-12-19", amount_cents: 6140, tipo: "r", description: "Transferência recebida" })
  ];
  assert.equal(Core.naoLancados(S, extrato, DE, ATE).length, 1);
});

test("cada lançamento casa com um débito só", () => {
  /* Dois pix de R$ 50 na mesma semana contra um único R$ 50 digitado: um
     está lançado, o outro não. Sem consumir o casamento, os dois passariam
     por lançados e o gasto sumiria. */
  const S = estado([lanc({ data: "2026-12-10", valor: 5000 })]);
  const extrato = [ex({ date: "2026-12-10" }), ex({ date: "2026-12-11" })];
  assert.equal(Core.naoLancados(S, extrato, DE, ATE).length, 1);
});

test("entrada no extrato não vira cobrança", () => {
  /* Salário e transferência do Bradesco chegam como crédito. A pergunta é
     sobre dinheiro que SAIU; acusar entrada seria ruído garantido. */
  const S = estado([]);
  const extrato = [ex({ tipo: "r", amount_cents: 430000, description: "Transferência recebida" })];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("compra no cartão não é cobrada do extrato", () => {
  /* Ela não passa na conta corrente: a fatura sai inteira, de uma vez, no
     dia do pagamento. Procurar cada compra no extrato acusaria todas. */
  const S = estado([lanc({ conta: "nubank", imported: true, valor: 8122 })]);
  const extrato = [ex({ amount_cents: 486476, description: "Pagamento de fatura" })];
  const falta = Core.naoLancados(S, extrato, DE, ATE);
  assert.equal(falta.length, 1, "a fatura saiu da conta e precisa estar lançada");
  assert.equal(falta[0].valor, 486476);
});

test("o pagamento da fatura lançado à mão casa com a saída do extrato", () => {
  const S = estado([lanc({ data: "2026-12-22", valor: 486476, desc: "Fatura Nubank" })]);
  const extrato = [ex({ date: "2026-12-22", amount_cents: 486476,
    description: "Pagamento de fatura" })];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("fora do período não é olhado", () => {
  const S = estado([]);
  const extrato = [ex({ date: "2026-11-28" }), ex({ date: "2027-01-02" })];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

test("sem extrato nenhum, não inventa aviso", () => {
  assert.deepEqual(Core.naoLancados(estado([]), [], DE, ATE), []);
  assert.deepEqual(Core.naoLancados(estado([]), null, DE, ATE), []);
});

test("conta fixa lançada como série também conta como lançada", () => {
  /* O AP sai da conta todo dia 20 e está no app como série mensal. Se a
     série não contasse, o aviso repetiria todo mês o que está certo. */
  const S = estado([lanc({ data: "2026-12-20", valor: 186000, desc: "AP", rep: "m" })]);
  const extrato = [ex({ date: "2026-12-20", amount_cents: 186000,
    description: "Pagamento de boleto" })];
  assert.deepEqual(Core.naoLancados(S, extrato, DE, ATE), []);
});

/* ---------- no briefing ---------- */

test("a conferência fecha a mensagem, com no máximo três itens", () => {
  /* Fecha e não abre porque fala do passado; as linhas de cima falam do que
     ainda dá para decidir hoje. Três itens porque a lista existe para ser
     resolvida numa sentada — dez viram parede. */
  const S = estado([{ id: "m0", data: "2026-12-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  const extrato = [
    ex({ date: "2026-12-20", amount_cents: 15000, description: "Pix - BAR" }),
    ex({ date: "2026-12-21", amount_cents: 8000, description: "Pix - UBER" }),
    ex({ date: "2026-12-22", amount_cents: 4000, description: "Debito - PADARIA" }),
    ex({ date: "2026-12-22", amount_cents: 2500, description: "Pix - BANCA" })
  ];
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-12-23", extrato));
  assert.match(t, /Saiu da conta e não está lançado:/);
  assert.match(t, /• 20\/12 — Pix - BAR R\$\s150,00/);
  assert.match(t, /E mais 1\./);
  assert.ok(t.indexOf("Saiu da conta") > t.indexOf("Menor saldo previsto"),
    "fecha a mensagem");
});

test("sem pendência, a mensagem não ganha linha nenhuma", () => {
  const S = estado([{ id: "m0", data: "2026-12-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-12-23", []));
  assert.ok(!/Saiu da conta/.test(t));
});

test("sem extrato configurado, o briefing segue igual ao de antes", () => {
  /* O extrato é melhoria. Quem não o tem — ou o tem quebrado — continua
     recebendo o resumo inteiro. */
  const S = estado([{ id: "m0", data: "2026-12-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-12-23"));
  assert.match(t, /Menor saldo previsto/);
  assert.ok(!/Saiu da conta/.test(t));
});

test("só os últimos sete dias entram na conferência", () => {
  /* Trinta dias viram arqueologia: aviso que não dá para resolver hoje é
     aviso que se aprende a ignorar. */
  const S = estado([{ id: "m0", data: "2026-12-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  const antigo = [ex({ date: "2026-12-10", amount_cents: 9900, description: "Pix velho" })];
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-12-23", antigo));
  assert.ok(!/Pix velho/.test(t));
});

test("crédito comum no mesmo dia NÃO anula a saída", () => {
  /* O caso que custou caro: em 09/12 saíram R$ 300 para a psiquiatra e no
     mesmo dia entraram R$ 300 de outra pessoa. Compensando por valor+dia,
     os dois se anulavam e o único aviso verdadeiro do mês sumia. Só o
     crédito de cobertura do Nubank anula, e ele se identifica pelo texto
     do sistema. */
  const S = estado([]);
  const extrato = [
    ex({ date: "2026-12-09", amount_cents: 30000, description: "Pix|LUZ PSIQUIATRIA" }),
    ex({ date: "2026-12-09", amount_cents: 30000, tipo: "r",
      description: "Transferência Recebida|MARICELMA LANERA" })
  ];
  const falta = Core.naoLancados(S, extrato, DE, ATE);
  assert.equal(falta.length, 1, "o gasto continua sendo avisado");
  assert.match(falta[0].desc, /PSIQUIATRIA/);
});

test("transferência para si mesmo ainda aparece — limitação conhecida", () => {
  /* ~1 por mês no extrato real (5 em 4 meses). Não há regra genérica que a
     reconheça sem informação que o app não tem: casar pelo nome que aparece
     dos dois lados derrubaria um gasto real para um amigo que também
     transfere de volta. Entre uma linha reconhecível por mês e um gasto
     sumindo calado, fica a linha. */
  const S = estado([]);
  const extrato = [ex({ date: "2026-12-01", amount_cents: 60000,
    description: "Transferência enviada pelo Pix|Leandro Lanera Telesphoro" })];
  assert.equal(Core.naoLancados(S, extrato, DE, ATE).length, 1);
});
