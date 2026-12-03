"use strict";
/*
 * Contador semanal: quanto já foi consumido nesta semana, em qualquer meio
 * de pagamento.
 *
 * Existe porque comprar no crédito esconde o custo — ele aparece na fatura 20
 * a 50 dias depois, quando a decisão já não tem volta. O caso que define o
 * desenho é o do fim de semana em que o teto foi estourado e só se soube dois
 * dias depois, conferindo o extrato.
 *
 * Mediu só cartão por um tempo, porque a premissa era comprar só no crédito.
 * Metade do consumo saía por pix, e os testes de "consumo fora do cartão"
 * abaixo existem para que a premissa não volte sem ninguém notar.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");

/* 2026-11-16 é uma segunda-feira; 2026-11-22, o domingo da mesma semana. */
const SEG = "2026-11-16", DOM = "2026-11-22";

function estado(tx, teto) {
  const S = {
    v: 1, rev: 1, sample: false,
    accounts: [
      { id: "cc", nome: "Conta corrente", saldoInicial: 0, cor: "#1F7A78" },
      { id: "nubank", nome: "Nubank", saldoInicial: 0, cor: "#820AD1" }
    ],
    categories: [{ id: "out", nome: "Outras", tipo: "d", cor: "#7A7469" }],
    tx: tx || []
  };
  if (teto !== undefined) S.tetoSemanal = teto;
  return S;
}
function compra(o) {
  return Object.assign({ id: "pg-" + Math.random(), data: SEG, desc: "Compra",
    valor: 1000, tipo: "d", cat: "out", conta: "nubank", ok: true, imported: true,
    fatura: null, pagamento: false }, o);
}

/* ---------- o que entra na conta ---------- */

test("soma as compras do cartão na semana corrente", () => {
  const pg = [compra({ valor: 30000 }), compra({ data: "2026-11-18", valor: 42900 })];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.gasto, 72900);
  assert.equal(r.de, SEG);
  assert.equal(r.ate, DOM);
});

test("a semana vai de segunda a domingo, qualquer que seja o dia de hoje", () => {
  for (const hoje of [SEG, "2026-11-18", DOM]) {
    const r = Core.gastoDaSemana(estado(), [], hoje);
    assert.equal(r.de, SEG, "segunda de " + hoje);
    assert.equal(r.ate, DOM, "domingo de " + hoje);
  }
  /* A segunda seguinte abre semana nova — é o ponto de reinício que torna
     "quanto ainda posso gastar" uma pergunta respondível. */
  assert.equal(Core.gastoDaSemana(estado(), [], "2026-11-23").de, "2026-11-23");
});

test("compra de outra semana não entra", () => {
  const pg = [compra({ data: "2026-11-15" }), compra({ data: "2026-11-23" })];
  assert.equal(Core.gastoDaSemana(estado(), pg, "2026-11-18").gasto, 0);
});

/* ---------- o que fica de fora ---------- */

test("pagar a fatura não é gastar", () => {
  /* As compras já foram contadas no dia de cada uma. Mesma regra do resumo
     diário: contar a liquidação de novo dobraria o gasto. */
  const pg = [compra({ valor: 5000 }),
    compra({ valor: 66000, tipo: "r", desc: "Pagamento recebido", pagamento: true })];
  const S = estado([{ id: "m1", data: SEG, desc: "Fatura Nubank", valor: 66000,
    tipo: "d", cat: "car", conta: "cc", ok: true }]);
  assert.equal(Core.gastoDaSemana(S, pg, "2026-11-18").gasto, 5000);
});

test("conta fixa não entra, e é a recorrência que a identifica", () => {
  /* AP, condomínio e luz têm orçamento próprio — contá-los tornaria o teto
     inútil. O sinal é `rep: "m"`: não existe "deixar de pagar o condomínio"
     numa semana apertada, então não é decisão que o teto governe. */
  const S = estado([
    { id: "m1", data: SEG, desc: "AP", valor: 180000, tipo: "d", cat: "mor", conta: "cc", ok: true, rep: "m" },
    { id: "m2", data: SEG, desc: "Condomínio", valor: 60000, tipo: "d", cat: "mor", conta: "cc", ok: true, rep: "m" }
  ]);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 0);
});

/* ---------- consumo fora do cartão ---------- */

test("pix e débito contam no teto", () => {
  /* A premissa de comprar só no crédito caiu: em duas semanas foram
     R$ 1.150 em pix e débito, com o contador marcando R$ 0,00 numa delas.
     Teto que ignora metade do consumo não freia nada. */
  const S = estado([
    { id: "m1", data: SEG, desc: "Weed", valor: 66000, tipo: "d", cat: "sau", conta: "cc", ok: true },
    { id: "m2", data: "2026-11-18", desc: "Faxina", valor: 19000, tipo: "d", cat: "mor", conta: "cc", ok: true }
  ], 63500);
  const r = Core.gastoDaSemana(S, [compra({ valor: 5000 })], "2026-11-18");
  assert.equal(r.gasto, 90000, "cartão mais conta corrente");
  assert.equal(r.compras, 3);
  assert.equal(r.estourou, true);
});

test("pagamento de fatura de qualquer cartão fica de fora", () => {
  /* Pela descrição, não pela categoria: as faturas manuais foram lançadas
     ora em "Moradia", ora em "Cartão de crédito". */
  const S = estado([
    { id: "m1", data: SEG, desc: "Fatura Santander", valor: 533000, tipo: "d", cat: "mor", conta: "cc", ok: true },
    { id: "m2", data: SEG, desc: "Fatura Nubank", valor: 66000, tipo: "d", cat: "car", conta: "cc", ok: true },
    { id: "m3", data: SEG, desc: "Fatura Master", valor: 288000, tipo: "d", cat: "car", conta: "cc", ok: true },
    { id: "m4", data: SEG, desc: "Fatura Santader", valor: 533000, tipo: "d", cat: "mor", conta: "cc", ok: true },
    { id: "m5", data: SEG, desc: "Pagamento fatura Santander", valor: 380000, tipo: "d", cat: "mor", conta: "cc", ok: true }
  ], 63500);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 0);
});

test("parcela de empréstimo não é consumo, mesmo lançada solta", () => {
  /* As 12 parcelas do empréstimo do Nubank foram lançadas uma a uma, sem
     `rep` e sem `parcela`: para a estrutura são compras avulsas. Sem a regra
     pela descrição, todo dia 20 apareceria com R$ 549,24 de consumo que não
     existe — 86% do teto da semana. */
  const S = estado([
    { id: "m1", data: SEG, desc: "Parcela empréstimo 1/12", valor: 54924, tipo: "d", cat: "orc", conta: "cc", ok: false },
    { id: "m2", data: SEG, desc: "Emprestimo AP", valor: 36500, tipo: "d", cat: "mor", conta: "cc", ok: true, rep: "p", parcela: 2, total: 5 },
    { id: "m3", data: SEG, desc: "Financiamento do carro", valor: 90000, tipo: "d", cat: "out", conta: "cc", ok: true }
  ], 63500);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 0);
});

test("tomar empréstimo é receita, não abate nada", () => {
  const S = estado([
    { id: "m1", data: SEG, desc: "Empréstimo", valor: 500000, tipo: "r", cat: "orc", conta: "cc", ok: true },
    { id: "m2", data: SEG, desc: "Mercado", valor: 8000, tipo: "d", cat: "out", conta: "cc", ok: true }
  ], 63500);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 8000);
});

test("série manual parcelada: a primeira conta, as seguintes não", () => {
  /* Mesma regra da parcela do cartão, e pela mesma razão: "2 de 5" quer
     dizer que a decisão foi tomada numa semana que já passou. A regra era
     restrita ao cartão e deixava a série manual passar inteira. */
  const primeira = { id: "m1", data: SEG, desc: "Sofá", valor: 40000, tipo: "d",
    cat: "out", conta: "cc", ok: true, rep: "p", parcela: 1, total: 5 };
  const terceira = Object.assign({}, primeira, { id: "m2", parcela: 3 });
  assert.equal(Core.gastoDaSemana(estado([primeira], 63500), [], "2026-11-18").gasto, 40000);
  assert.equal(Core.gastoDaSemana(estado([terceira], 63500), [], "2026-11-18").gasto, 0);
});

test('"Faturamento" não é pagamento de fatura', () => {
  /* O limite de palavra é o que separa os dois. Sem ele, qualquer descrição
     que comece com essas sete letras escaparia do teto. */
  const S = estado([
    { id: "m1", data: SEG, desc: "Faturamento do mês", valor: 12000, tipo: "d", cat: "out", conta: "cc", ok: true }
  ], 63500);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 12000);
});

test("receita na conta corrente não vira gasto", () => {
  const S = estado([
    { id: "m1", data: SEG, desc: "Salário", valor: 420000, tipo: "r", cat: "sal", conta: "cc", ok: true }
  ], 63500);
  assert.equal(Core.gastoDaSemana(S, [], "2026-11-18").gasto, 0);
});

test("salário não abate encargo do cartão", () => {
  /* O encontro de contas do encargo é restrito ao cartão. Se pegasse
     crédito da conta corrente, um salário zeraria o aviso de rotativo. */
  const S = estado([
    { id: "m1", data: SEG, desc: "Salário", valor: 420000, tipo: "r", cat: "sal", conta: "cc", ok: true }
  ], 63500);
  const pg = [compra({ valor: 5100, desc: "Multa de atraso", cat: "car" })];
  assert.equal(Core.gastoDaSemana(S, pg, "2026-11-18").encargos, 5100);
});

test("estorno no cartão não vira gasto", () => {
  const pg = [compra({ valor: 10000 }), compra({ valor: 4000, tipo: "r", desc: "Estorno" })];
  assert.equal(Core.gastoDaSemana(estado(), pg, "2026-11-18").gasto, 10000);
});

/* ---------- encargo do cartão ---------- */

test("rotativo e juros não entram no gasto da semana", () => {
  /* Encargo é consequência de decisão passada. Contá-lo torna o teto inútil
     como freio: não existe "deixar de gastar" um juro já cobrado. */
  const pg = [
    compra({ valor: 5810, cat: "mer" }),
    compra({ valor: 254042, desc: "Saldo em rotativo", cat: "car" }),
    compra({ valor: 1234, desc: "Juros de atraso", cat: "car" })
  ];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.gasto, 5810, "só a compra");
  assert.equal(r.encargos, 255276, "o encargo vem à parte, não some");
  assert.equal(r.estourou, false);
});

test("o par de rolagem do rotativo não vira gasto", () => {
  /* A Pluggy manda `Saldo em rotativo` como débito e `Crédito de rotativo`
     de valor idêntico anulando. Olhando só `tipo === "d"`, o contador somava
     o débito e ignorava o crédito: R$ 5.080,84 de rolagem viraram "compras"
     e um gasto real de R$ 677 apareceu como R$ 5.937. */
  const pg = [
    compra({ valor: 254042, desc: "Saldo em rotativo", cat: "car" }),
    compra({ valor: 254042, desc: "Crédito de rotativo", tipo: "r", cat: "car" }),
    compra({ valor: 254042, desc: "Saldo em atraso", cat: "car" }),
    compra({ valor: 254042, desc: "Crédito de atraso", tipo: "r", cat: "car" }),
    compra({ valor: 67735, cat: "mer" })
  ];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.gasto, 67735, "a rolagem não é compra");
  /* E nem vira aviso: o par se anula, então o encargo líquido é zero.
     Somar só os débitos transformaria contabilidade em alarme falso. */
  assert.equal(r.encargos, 0);
});

test("encargo é líquido: multa real sobrevive à rolagem", () => {
  /* O caso de 27/11: pares de R$ 2.540,42 que se anulam mais uma multa de
     R$ 51 que não tem par. Só a multa é dinheiro. */
  const pg = [
    compra({ valor: 254042, desc: "Saldo em rotativo", cat: "car" }),
    compra({ valor: 254042, desc: "Crédito de rotativo", tipo: "r", cat: "car" }),
    compra({ valor: 5100, desc: "Multa de atraso", cat: "car" })
  ];
  assert.equal(Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18").encargos, 5100);
});

test("crédito maior que débito não vira encargo negativo", () => {
  const pg = [
    compra({ valor: 1000, desc: "Juros", cat: "car" }),
    compra({ valor: 5000, desc: "Estorno de juros", tipo: "r", cat: "car" })
  ];
  assert.equal(Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18").encargos, 0);
});

test("sem encargo, o campo vem zerado", () => {
  const r = Core.gastoDaSemana(estado([], 63500), [compra({ valor: 5000 })], "2026-11-18");
  assert.equal(r.encargos, 0);
});

test("o texto avisa do encargo sem somá-lo ao teto", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  S.accounts[0].saldoInicial = 5000000;
  const pg = [compra({ valor: 42000 }), compra({ valor: 526032, desc: "Saldo em rotativo", cat: "car" })];
  const t = Core.resumoTexto(Core.resumoDiario(S, pg, "2026-11-18"));
  assert.match(t, /R\$\s420,00 de R\$\s635,00 — restam R\$\s215,00/);
  assert.match(t, /Atenção: R\$\s5\.260,32 de encargos do cartão nesta semana \(fora do teto\)\./);
});

test("sem encargo, nenhuma linha de encargo", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  S.accounts[0].saldoInicial = 500000;
  const t = Core.resumoTexto(Core.resumoDiario(S, [compra({ valor: 5000 })], "2026-11-18"));
  assert.ok(!/encargos/.test(t));
});

/* ---------- parcelamento ---------- */

test("parcela de compra antiga não é gasto desta semana", () => {
  /* A 10/12 chega datada deste mês porque é quando é cobrada, mas o
     compromisso é de meses atrás e já está nas faturas contratadas sobre as
     quais o teto foi calculado. Contá-la é contar duas vezes — foi o que
     inflou uma semana real de R$ 242,60 para R$ 363,50. */
  const pg = [
    compra({ valor: 5810, desc: "Supermercado" }),
    compra({ valor: 3574, desc: "Mercadolivre", parcela: 10, total: 12 }),
    compra({ valor: 5716, desc: "Mapcon", parcela: 3, total: 3 }),
    compra({ data: "2026-11-22", valor: 2800, desc: "Ticketmaster", parcela: 3, total: 6 })
  ];
  assert.equal(Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18").gasto, 5810);
});

test("a primeira parcela conta, porque o caixa sai agora", () => {
  const pg = [compra({ valor: 17247, desc: "Tabacaria", parcela: 1, total: 3 })];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.gasto, 17247);
});

test("parcelamento novo é reportado pelo compromisso inteiro", () => {
  /* R$ 172,47 no caixa, mas R$ 517,41 de dívida assumida. É o total que a
     decisão custou, e é ele que precisa aparecer. */
  const pg = [compra({ valor: 17247, desc: "Tabacaria", parcela: 1, total: 3 })];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.deepEqual(r.parcelamentos, [
    { desc: "Tabacaria", parcelas: 3, parcela: 17247, total: 51741 }
  ]);
});

test("compra à vista não vira parcelamento", () => {
  const pg = [compra({ valor: 5810, parcela: 1, total: 1 }), compra({ valor: 1000 })];
  assert.deepEqual(Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18").parcelamentos, []);
});

/* ---------- o teto ---------- */

test("com teto, diz quanto resta", () => {
  const pg = [compra({ valor: 42000 })];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.resta, 21500);
  assert.equal(r.estourou, false);
});

test("estourado, diz quanto passou", () => {
  const pg = [compra({ valor: 72900 })];
  const r = Core.gastoDaSemana(estado([], 63500), pg, "2026-11-18");
  assert.equal(r.estourou, true);
  assert.equal(r.resta, -9400);
});

test("sem teto configurado, informa sem julgar", () => {
  /* O teto muda conforme a dívida encolhe, então mora no estado e não no
     código. Quem ainda não definiu um continua vendo o gasto. */
  const r = Core.gastoDaSemana(estado(), [compra({ valor: 5000 })], "2026-11-18");
  assert.equal(r.gasto, 5000);
  assert.equal(r.teto, 0);
  assert.equal(r.resta, null);
  assert.equal(r.estourou, false);
});

/* ---------- no texto do briefing ---------- */

test("o texto do resumo mostra a semana e o que resta", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  const pg = [compra({ valor: 42000 })];
  const t = Core.resumoTexto(Core.resumoDiario(S, pg, "2026-11-18"));
  assert.match(t, /Semana \(16\/11 a 22\/11\): R\$\s420,00 de R\$\s635,00/);
  assert.match(t, /restam R\$\s215,00/);
});

test("o período aparece mesmo sem teto configurado", () => {
  /* Chegando todo dia, a mensagem precisa dizer de que semana fala: na
     segunda, zero é semana nova; no domingo, é semana sem gasto. */
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [compra({ valor: 5000 })], "2026-11-18"));
  assert.match(t, /Semana \(16\/11 a 22\/11\): R\$\s50,00 de consumo\./);
});

test("com teto, o texto não traz um segundo orçamento semanal", () => {
  /* `porSemana` e `tetoSemanal` são os dois orçamentos de semana e
     respondem perguntas diferentes — chegaram a divergir 3,5× na mesma
     mensagem (R$ 635 contra R$ 177,98). Quem definiu teto já respondeu. */
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  S.accounts[0].saldoInicial = 500000;   /* no azul, para cair no ramo normal */
  const t = Core.resumoTexto(Core.resumoDiario(S, [compra({ valor: 8516 })], "2026-11-16"));
  assert.ok(!/Dá para gastar/.test(t), "um orçamento semanal por mensagem");
  assert.match(t, /Semana \(/, "o teto é o orçamento que fica");
  /* O menor saldo continua: é indicador de risco, não orçamento. */
  assert.match(t, /Menor saldo previsto/);
});

test("sem teto, o orçamento por semana continua aparecendo", () => {
  /* Sem teto definido, `porSemana` é a única orientação disponível. */
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }]);
  S.accounts[0].saldoInicial = 500000;
  const t = Core.resumoTexto(Core.resumoDiario(S, [compra({ valor: 8516 })], "2026-11-16"));
  assert.match(t, /Dá para gastar R\$\s.* por semana até/);
  assert.match(t, /Menor saldo previsto/);
});

test("o texto anuncia parcelamento novo pelo total", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  S.accounts[0].saldoInicial = 500000;
  const pg = [compra({ valor: 17247, desc: "LN MULTIMARCAS", parcela: 1, total: 3 })];
  const t = Core.resumoTexto(Core.resumoDiario(S, pg, "2026-11-18"));
  assert.match(t, /Atenção: parcelamento novo — LN MULTIMARCAS em 3× \(R\$\s517,41 no total\)\./);
});

test("sem parcelamento na semana, nenhuma linha de aviso", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  S.accounts[0].saldoInicial = 500000;
  const t = Core.resumoTexto(Core.resumoDiario(S, [compra({ valor: 5810 })], "2026-11-18"));
  assert.ok(!/parcelamento novo/.test(t));
});

test("estourado, o texto avisa em vez de dizer quanto resta", () => {
  const S = estado([{ id: "m0", data: "2026-11-01", desc: "marco", valor: 0,
    tipo: "d", cat: "out", conta: "cc", ok: true }], 63500);
  const pg = [compra({ valor: 72900 })];
  const t = Core.resumoTexto(Core.resumoDiario(S, pg, "2026-11-18"));
  assert.match(t, /estourou R\$\s94,00/);
  assert.ok(!/restam/.test(t), "não faz sentido falar em resto depois de estourar");
});
