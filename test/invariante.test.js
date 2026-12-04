"use strict";
/*
 * O invariante que amarra as duas metades da mensagem.
 *
 * O fechamento da semana e a linha "ontem você gastou" leem os mesmos fatos
 * por caminhos diferentes: um soma um intervalo de sete dias, o outro soma um
 * dia de cada vez. Se os dois não derem o mesmo total, a mensagem se
 * contradiz — e foi o que aconteceu três vezes:
 *
 *   - o contador somava parcela antiga e o "ontem" não (PR #12);
 *   - o "ontem" somava conta fixa e dívida e o contador não (PR #20);
 *   - a parcela de série manual sumia do "ontem" e o fechamento já a
 *     ignorava, então os totais batiam mas o dinheiro sumia da tela (#21).
 *
 * Os testes abaixo não checam um valor: checam que os dois caminhos chegam
 * ao mesmo número, com um cenário que contém um exemplar de cada categoria
 * que já causou divergência. Regra nova que trate uma categoria de um jeito
 * só num dos lados quebra aqui, mesmo que ninguém se lembre deste arquivo.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");

/* 2026-11-16 é segunda; a semana vai até domingo, 22/11. */
const SEG = "2026-11-16", PROXIMA_SEG = "2026-11-23";
const addDays = (s, n) => {
  const d = new Date(s + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function estado(tx) {
  return {
    v: 1, rev: 1, sample: false, tetoSemanal: 52000,
    accounts: [
      { id: "cc", nome: "Conta corrente", saldoInicial: 500000, cor: "#1F7A78" },
      { id: "nubank", nome: "Nubank", saldoInicial: 0, cor: "#820AD1" }
    ],
    categories: [
      { id: "mer", nome: "Mercado", tipo: "d" }, { id: "sau", nome: "Saúde", tipo: "d" },
      { id: "mor", nome: "Moradia", tipo: "d" }, { id: "car", nome: "Cartão de crédito", tipo: "d" },
      { id: "out", nome: "Outras despesas", tipo: "d" }, { id: "sal", nome: "Salário", tipo: "r" }
    ],
    tx: tx.concat([{ id: "marco", data: "2026-11-01", desc: "marco", valor: 0,
      tipo: "d", cat: "out", conta: "cc", ok: true }])
  };
}
function cartao(o) {
  return Object.assign({ id: "pg-" + Math.random(), desc: "Compra", valor: 1000,
    tipo: "d", cat: "mer", conta: "nubank", ok: true, imported: true,
    fatura: "2026-12", pagamento: false, parcela: null, total: null }, o);
}

/* Um exemplar de cada coisa que já divergiu, espalhado pela semana. */
const MANUAIS = [
  { id: "a", data: "2026-11-16", desc: "AP", valor: 180000, tipo: "d", cat: "mor", conta: "cc", rep: "m", ok: true },
  { id: "b", data: "2026-11-17", desc: "Weed", valor: 66000, tipo: "d", cat: "sau", conta: "cc", ok: true },
  { id: "c", data: "2026-11-18", desc: "Parcela empréstimo 1/12", valor: 54924, tipo: "d", cat: "out", conta: "cc", ok: true },
  { id: "d", data: "2026-11-19", desc: "Emprestimo AP", valor: 36500, tipo: "d", cat: "mor", conta: "cc", rep: "p", parcela: 3, total: 5, ok: true },
  { id: "e", data: "2026-11-20", desc: "Faxina", valor: 19000, tipo: "d", cat: "mor", conta: "cc", ok: true },
  { id: "f", data: "2026-11-21", desc: "Salário", valor: 420000, tipo: "r", cat: "sal", conta: "cc", ok: true },
  { id: "g", data: "2026-11-22", desc: "Fatura Santander", valor: 533000, tipo: "d", cat: "mor", conta: "cc", ok: true }
];
const CARTAO = [
  cartao({ data: "2026-11-17", valor: 8122, desc: "Acougue" }),
  cartao({ data: "2026-11-18", valor: 17247, desc: "Tabacaria", parcela: 1, total: 3 }),
  cartao({ data: "2026-11-19", valor: 3574, desc: "Mercadolivre 10/12", parcela: 10, total: 12 }),
  cartao({ data: "2026-11-20", valor: 5100, desc: "Multa de atraso", cat: "car" }),
  cartao({ data: "2026-11-21", valor: 2425, desc: "Pizzaria", cat: "mer" })
];

function somaDosDias(S, pg) {
  let soma = 0;
  for (let i = 0; i < 7; i++) {
    soma += Core.resumoDiario(S, pg, addDays(SEG, i + 1)).gastos;
  }
  return soma;
}

test("o fechamento da semana é a soma dos sete dias dela", () => {
  const S = estado(MANUAIS);
  const f = Core.fechamentoSemana(S, CARTAO, PROXIMA_SEG);
  assert.equal(somaDosDias(S, CARTAO), f.gasto,
    "os dois caminhos têm que chegar ao mesmo número");
});

test("e esse número é só o consumo", () => {
  /* Trava o valor para que a igualdade acima não possa ser satisfeita por
     dois caminhos igualmente errados. Consumo: Weed 660 + Faxina 190 +
     Acougue 81,22 + Tabacaria 172,47 + Pizzaria 24,25 = 1.127,94. */
  const S = estado(MANUAIS);
  assert.equal(Core.fechamentoSemana(S, CARTAO, PROXIMA_SEG).gasto, 112794);
});

test("cada categoria fora do teto está de fato no cenário", () => {
  /* Um cenário que perdesse um dos casos passaria nos testes acima sem
     testar nada. Isto garante que os sete dias contêm o que deveriam. */
  const S = estado(MANUAIS);
  let fora = 0;
  for (let i = 0; i < 7; i++) fora += Core.resumoDiario(S, CARTAO, addDays(SEG, i + 1)).foraDoTeto;
  /* AP 1.800 + empréstimo 549,24 + parcela do AP 365 + fatura 5.330 +
     multa de atraso 51 = 8.095,24. A parcela 10/12 do cartão não entra:
     não sai da conta neste dia. */
  assert.equal(fora, 809524);
});

test("o teto do fechamento e o do contador são o mesmo", () => {
  const S = estado(MANUAIS);
  const f = Core.fechamentoSemana(S, CARTAO, PROXIMA_SEG);
  const s = Core.resumoDiario(S, CARTAO, "2026-11-20").semana;
  assert.equal(f.teto, s.teto);
  assert.equal(f.teto, 52000);
});
