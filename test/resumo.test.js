"use strict";
/*
 * Resumo diário: a conta que vai virar mensagem no Telegram.
 *
 * O caso que define o desenho é o do "menor saldo": com a fatura vencendo no
 * dia 24, o saldo mergulha no meio do mês e volta a subir com o salário.
 * Dividir o saldo do ÚLTIMO dia deixaria gastar dinheiro que não existe no
 * dia 24 — por isso a conta usa o ponto mais baixo.
 */
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Core = require("../core.js");

function estado(tx, contas) {
  return {
    v: 1, rev: 1, sample: false,
    accounts: contas || [
      { id: "cc", nome: "Conta corrente", saldoInicial: 100000, cor: "#1F7A78" },
      { id: "nubank", nome: "Nubank", saldoInicial: 0, cor: "#820AD1" }
    ],
    categories: [{ id: "out", nome: "Outras despesas", tipo: "d", cor: "#7A7469" }],
    tx: tx || []
  };
}
function manual(o) {
  return Object.assign({ id: "m" + Math.random(), data: "2026-10-10", desc: "Manual",
    valor: 1000, tipo: "d", cat: "out", conta: "cc", ok: true }, o);
}
function imp(o) {
  return Object.assign({ id: "pg-" + Math.random(), data: "2026-10-10", desc: "Compra",
    valor: 1000, tipo: "d", cat: "out", conta: "nubank", ok: true, imported: true,
    fatura: null, pagamento: false }, o);
}

/* ---------- gastos de ontem ---------- */

test("soma os gastos de ontem juntando cartão e lançamento manual", () => {
  const S = estado([manual({ data: "2026-10-14", valor: 3000, desc: "Feira" })]);
  const pg = [imp({ data: "2026-10-14", valor: 4590, desc: "iFood", fatura: "2026-10" })];
  const r = Core.resumoDiario(S, pg, "2026-10-15");
  assert.equal(r.ontem, "2026-10-14");
  assert.equal(r.gastos, 7590, "os dois entram");
  assert.deepEqual(r.itens.map(i => i.desc), ["iFood", "Feira"], "ordenado do maior para o menor");
});

test("conta a compra do dia dela, não o agregado da fatura", () => {
  /* A fatura cai no vencimento (24); o gasto aconteceu no dia 14. Usar o
     agregado diria "você gastou tudo no dia 24". */
  const S = estado([manual({ data: "2026-01-01", valor: 1 })]);
  const pg = [imp({ data: "2026-10-14", valor: 4590, fatura: "2026-10" })];
  assert.equal(Core.resumoDiario(S, pg, "2026-10-15").gastos, 4590);
  assert.equal(Core.resumoDiario(S, pg, "2026-10-25").gastos, 0, "no dia 25 não há gasto de ontem");
});

test("conta fixa e dívida não entram no gasto de ontem", () => {
  /* O ensaio da segunda 21/12 pegou isto: o fechamento da semana dava
     R$ 125,00 e logo abaixo vinha "Ontem você gastou R$ 2.349,24" — sendo
     que o dia 20 está DENTRO daquela semana. Eram o AP e a parcela do
     empréstimo. Duas linhas da mesma mensagem se contradizendo fazem
     duvidar das duas. */
  const S = estado([
    manual({ data: "2026-10-14", desc: "AP", valor: 180000, rep: "m" }),
    manual({ data: "2026-10-14", desc: "Parcela empréstimo 1/12", valor: 54924 }),
    manual({ data: "2026-10-14", desc: "Mercado", valor: 12500 })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.equal(r.gastos, 12500, "só o consumo");
  assert.deepEqual(r.itens.map(i => i.desc), ["Mercado"]);
  assert.equal(r.foraDoTeto, 234924, "o que saiu da conta sem ser consumo");
});

test("o que saiu fora do teto ganha linha própria, não some", () => {
  /* Omitir R$ 2.349 que saíram da conta seria o erro oposto: a mensagem
     passaria a mentir por omissão em vez de por contradição. */
  const S = estado([
    manual({ data: "2026-10-14", desc: "AP", valor: 180000, rep: "m" }),
    manual({ data: "2026-10-14", desc: "Mercado", valor: 12500 })
  ]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-10-15"));
  assert.match(t, /Ontem você gastou R\$\s125,00\./);
  assert.match(t, /• Fora do teto: R\$\s1\.800,00 em contas fixas e dívida\./);
});

test("sem nada fora do teto, a linha não aparece", () => {
  const S = estado([manual({ data: "2026-10-14", desc: "Mercado", valor: 12500 })]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-10-15"));
  assert.ok(!/Fora do teto/.test(t), "linha vazia é ruído");
});

test("parcela de compra antiga não entra no gasto de ontem", () => {
  /* Mesma regra do contador semanal: a 10/12 chega datada de hoje porque é
     quando é cobrada, mas o compromisso é antigo. Duas regras diferentes
     para as duas linhas da mesma mensagem seria pior que nenhuma. */
  const S = estado([manual({ data: "2026-01-01", valor: 1 })]);
  const pg = [
    imp({ data: "2026-10-14", valor: 17247, desc: "Tabacaria", fatura: "2026-10", parcela: 1, total: 3 }),
    imp({ data: "2026-10-14", valor: 3574, desc: "Mercadolivre", fatura: "2026-10", parcela: 10, total: 12 })
  ];
  const r = Core.resumoDiario(S, pg, "2026-10-15");
  assert.equal(r.gastos, 17247, "só a primeira parcela, que é o caixa de agora");
  assert.deepEqual(r.itens.map(i => i.desc), ["Tabacaria"]);
  assert.equal(r.foraDoTeto, 0, "parcela do cartão não sai da conta nesse dia");
});

test("parcela de série manual sai da conta e precisa aparecer", () => {
  /* A diferença com a parcela do cartão é de CAIXA: a do cartão está dentro
     da fatura, que sai inteira no dia 24; a manual (`rep: "p"`) sai da conta
     no dia dela. Tratadas igual, os R$ 365 do empréstimo do AP saíam em
     30/12 sem aparecer em lugar nenhum — nem no consumo, nem fora do teto. */
  const S = estado([
    manual({ data: "2026-10-14", desc: "Emprestimo AP", valor: 36500,
             rep: "p", parcela: 3, total: 5 })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.equal(r.gastos, 0, "não é consumo da semana");
  assert.equal(r.foraDoTeto, 36500, "mas o dinheiro saiu e tem que aparecer");
  assert.match(Core.resumoTexto(r), /• Fora do teto: R\$\s365,00/);
});

test("nenhuma das duas parcelas conta no teto da semana", () => {
  /* O contrapeso do teste acima: aparecer na mensagem não é entrar no teto.
     Lá a pergunta é "foi decisão desta semana?", e não foi em nenhum caso. */
  const S = estado([
    manual({ data: "2026-10-14", desc: "Emprestimo AP", valor: 36500,
             rep: "p", parcela: 3, total: 5 })
  ]);
  S.tetoSemanal = 52000;
  const pg = [imp({ data: "2026-10-14", valor: 3574, desc: "Mercadolivre",
                    fatura: "2026-10", parcela: 10, total: 12 })];
  assert.equal(Core.gastoDaSemana(S, pg, "2026-10-15").gasto, 0);
});

test("receita de ontem não entra nos gastos", () => {
  const S = estado([
    manual({ data: "2026-10-14", valor: 500000, tipo: "r", desc: "Salário" }),
    manual({ data: "2026-10-14", valor: 3000, tipo: "d", desc: "Feira" })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.equal(r.gastos, 3000);
  assert.deepEqual(r.itens.map(i => i.desc), ["Feira"]);
});

test("pagamento de fatura não conta como gasto do dia", () => {
  /* Já é o outro lado do lançamento da fatura; contar seria dobrar. */
  const S = estado([manual({ data: "2026-01-01", valor: 1 })]);
  const pg = [imp({ data: "2026-10-14", valor: 189666, tipo: "r",
    desc: "Pagamento recebido", pagamento: true })];
  assert.equal(Core.resumoDiario(S, pg, "2026-10-15").gastos, 0);
});

test("dia sem gasto nenhum devolve zero e lista vazia", () => {
  const r = Core.resumoDiario(estado([manual({ data: "2026-01-01" })]), [], "2026-10-15");
  assert.equal(r.gastos, 0);
  assert.deepEqual(r.itens, []);
});

test("ontem no mês anterior é tratado normalmente", () => {
  /* No dia 1º, "ontem" é o último dia do mês passado. */
  const S = estado([manual({ data: "2026-09-30", valor: 7000, desc: "Último de setembro" })]);
  const r = Core.resumoDiario(S, [], "2026-10-01");
  assert.equal(r.ontem, "2026-09-30");
  assert.equal(r.gastos, 7000);
});

test("ontem na virada do ano", () => {
  const S = estado([manual({ data: "2026-12-31", valor: 5000 })]);
  const r = Core.resumoDiario(S, [], "2027-01-01");
  assert.equal(r.ontem, "2026-12-31");
  assert.equal(r.gastos, 5000);
});

/* ---------- menor saldo e orçamento semanal ---------- */

test("o menor saldo cai no dia da fatura, não no fim do mês", () => {
  /* Saldo 1.000; fatura de 600 vence dia 24; salário de 500 entra dia 28.
     Fim do mês = 900, mas o ponto mais baixo é 400 no dia 24. */
  const S = estado([
    manual({ data: "2026-10-01", valor: 0, desc: "marco inicial" }),
    manual({ data: "2026-10-28", valor: 50000, tipo: "r", desc: "Salário" })
  ]);
  const pg = [imp({ data: "2026-10-10", valor: 60000, fatura: "2026-10" })];
  const r = Core.resumoDiario(S, pg, "2026-10-05");
  assert.equal(r.menorSaldoEm, "2026-10-24");
  assert.equal(r.menorSaldo, 40000);
  assert.equal(r.saldoFimDoMes, 90000, "o fim do mês é maior — por isso não serve de base");
  assert.ok(r.porSemana < r.saldoFimDoMes / r.semanasRestantes, "o orçamento usa o vale, não o fim");
});

test("o que já passou no mês não limita o que falta", () => {
  /* Uma despesa pesada no dia 2 não pode continuar puxando o mínimo para
     baixo quando já estamos no dia 20. */
  const S = estado([
    manual({ data: "2026-10-02", valor: 90000, desc: "Despesa velha" }),
    manual({ data: "2026-10-20", valor: 1000, desc: "Hoje" })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-20");
  assert.ok(r.menorSaldo >= 0, "o saldo já absorveu a despesa do dia 2");
  assert.ok(r.menorSaldoEm >= "2026-10-20");
});

test("a janela conta os dias dos dois meses", () => {
  const S = estado([manual({ data: "2026-10-01", valor: 0 })]);
  const r = Core.resumoDiario(S, [], "2026-10-25");
  assert.equal(r.diasRestantes, 37, "7 dias de outubro mais os 30 de novembro");
  assert.equal(r.semanasRestantes, 6);
  assert.equal(r.fimDaJanela, "2026-11-30");
});

test("no último dia do mês a janela ainda tem o mês seguinte inteiro", () => {
  /* Era a patologia da janela de um mês só: em 31/10 sobrava "1 semana" e o
     orçamento liberava de uma vez o buffer que tinha de durar novembro. */
  const S = estado([manual({ data: "2026-10-01", valor: 0 })]);
  const r = Core.resumoDiario(S, [], "2026-10-31");
  assert.equal(r.diasRestantes, 31);
  assert.equal(r.semanasRestantes, 5);
  assert.ok(Number.isFinite(r.porSemana));
});

test("a janela vira o ano sem inventar mês 13", () => {
  const S = estado([manual({ data: "2026-12-01", valor: 0 })]);
  const r = Core.resumoDiario(S, [], "2026-12-20");
  assert.equal(r.fimDaJanela, "2027-01-31");
  assert.equal(r.menorSaldo, 100000, "sem lançamento, o saldo inicial atravessa a janela");
});

test("compra no crédito que vence no mês seguinte entra na conta", () => {
  /* O motivo de a janela ter dois meses: compra feita depois do fechamento
     (dia 17) só vence em 24 do mês seguinte. Com a janela terminando em
     31/10, o orçamento ignorava justamente a consequência do gasto da
     semana — e quem compra no crédito gasta sempre assim. */
  const S = estado([manual({ data: "2026-10-01", valor: 0, desc: "marco" })]);
  const pg = [imp({ data: "2026-10-20", valor: 70000, fatura: "2026-11" })];
  const r = Core.resumoDiario(S, pg, "2026-10-21");
  assert.equal(r.menorSaldoEm, "2026-11-24", "o vale está em novembro");
  assert.equal(r.menorSaldo, 30000);
});

test("saldo negativo vira aviso de rombo, não orçamento negativo", () => {
  const S = estado([manual({ data: "2026-10-20", valor: 200000, desc: "Despesa grande" })]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.equal(r.vermelho, true);
  assert.ok(r.menorSaldo < 0);
  assert.equal(r.porSemana, 0, "não existe 'pode gastar' negativo");
});

test("o orçamento é arredondado para baixo", () => {
  const S = estado([manual({ data: "2026-10-01", valor: 0 })],
    [{ id: "cc", nome: "CC", saldoInicial: 10000, cor: "#111111" }]);
  const r = Core.resumoDiario(S, [], "2026-10-04");
  assert.equal(r.porSemana, Math.floor(r.menorSaldo / r.semanasRestantes),
    "centavo a mais no orçamento é centavo que falta no fim");
});

test("considera todas as contas somadas", () => {
  const S = estado([manual({ data: "2026-10-01", valor: 0 })], [
    { id: "cc", nome: "CC", saldoInicial: 50000, cor: "#111111" },
    { id: "poup", nome: "Poupança", saldoInicial: 70000, cor: "#222222" }
  ]);
  assert.equal(Core.resumoDiario(S, [], "2026-10-10").menorSaldo, 120000);
});

/* ---------- pagamento da fatura lançado à mão ---------- */

/*
 * Antes da Pluggy, lançar "Fatura Nubank" à mão era a única forma de
 * registrar o cartão. Com o agregado vindo da Pluggy, o mesmo dinheiro
 * passou a sair duas vezes — e ainda aparecia como gasto do dia.
 */

test("pagamento manual da fatura não conta como gasto de ontem", () => {
  /* As compras já foram contadas no dia de cada uma; a fatura é só a
     liquidação delas. Somar as duas coisas inflava "ontem você gastou". */
  const S = estado([
    manual({ data: "2026-10-20", valor: 180000, desc: "AP" }),
    manual({ data: "2026-10-20", valor: 66000, desc: "Fatura Nubank", cat: "car" })
  ]);
  const pg = [imp({ data: "2026-10-10", valor: 66000, cat: "car", fatura: "2026-10" })];
  const r = Core.resumoDiario(S, pg, "2026-10-21");
  assert.equal(r.gastos, 180000, "só o AP");
  assert.deepEqual(r.itens.map(i => i.desc), ["AP"]);
});

test("pagamento manual da fatura não desconta duas vezes do saldo", () => {
  const marco = manual({ data: "2026-10-01", valor: 0 });
  const pg = [imp({ data: "2026-10-10", valor: 66000, cat: "car", fatura: "2026-10" })];
  const semManual = Core.realNow(estado([marco]), pg, "all");
  const comManual = Core.realNow(estado([marco,
    manual({ data: "2026-10-20", valor: 66000, desc: "Fatura Nubank", cat: "car" })]), pg, "all");
  assert.equal(comManual, semManual, "o agregado da Pluggy é a única cobrança da fatura");
});

test("sem fatura agregada no mês, o lançamento manual continua valendo", () => {
  /* Histórico anterior à Pluggy: ali a fatura lançada à mão é o único
     registro que existe da despesa, e descartá-la sumiria com ela. */
  const S = estado([
    manual({ data: "2026-01-01", valor: 0 }),
    manual({ data: "2026-03-24", valor: 50000, desc: "Fatura Nubank", cat: "car" })
  ]);
  assert.equal(Core.realNow(S, [], "all"), 50000, "100.000 de saldo inicial menos a fatura");
});

test("quem fica é o lançamento manual; o agregado da Pluggy é que sai", () => {
  /* Dos dois, só um pode contar. Fica o manual porque ele tem a DATA e o
     VALOR do dinheiro que saiu da conta; o agregado só sabe quanto a fatura
     é, e só vira realizado no vencimento. O descartado continua visível,
     com marca — senão pareceria dado perdido. */
  const S = estado([
    manual({ data: "2026-10-01", valor: 0 }),
    manual({ data: "2026-10-20", valor: 66000, desc: "Fatura Nubank", cat: "car" })
  ]);
  const pg = [imp({ data: "2026-10-10", valor: 66000, cat: "car", fatura: "2026-10" })];
  const ser = Core.monthSeries(S, pg, 2026, 9, "all");
  assert.ok(ser.list.some(t => t.desc === "Fatura Nubank" && !t.isFatura),
    "o manual fica em `list`, que é o que conta");
  assert.ok(!ser.list.some(t => t.isFatura), "o agregado sai das somas");
  assert.equal(ser.days[19].eout, 66000, "a saída é no dia 20, quando pagou");
  assert.equal(ser.days[23].eout, 0, "e não no dia 24, que é só o vencimento");
  assert.deepEqual(ser.substituidas.map(t => t.isFatura), [true]);
  assert.equal(ser.substituidas[0].substituida, true, "a tela precisa da marca pro selo");
});

test("pagar a fatura adiantado não abre buraco no saldo", () => {
  /* O caso real de 22/12/2026: a fatura de 24/12 foi paga dois dias antes.
     Com o agregado ganhando, o lançamento de R$ 4.864,76 era descartado e o
     agregado ainda não valia (`ok: venc <= hoje`) — o "Saldo hoje" marcou
     −R$ 4.436,77 com R$ 338,91 no banco, por três dias. */
  const S = estado([
    manual({ data: "2026-12-01", valor: 1000000, tipo: "r", desc: "Saldo" }),
    manual({ data: "2026-12-22", valor: 486476, desc: "Fatura Nubank", cat: "car" })
  ], [{ id: "cc", nome: "Conta corrente", saldoInicial: 0, cor: "#1F7A78" },
      { id: "nubank", nome: "Nubank", saldoInicial: 0, cor: "#820AD1" }]);
  const pg = [imp({ data: "2026-12-10", valor: 479088, cat: "car", fatura: "2026-12" })];
  /* Em 23/12 o vencimento ainda não chegou. */
  assert.equal(Core.balanceBefore(S, pg, "2026-12-23", "all", true), 1000000 - 486476,
    "só o que saiu da conta, uma vez");
});

test("pagamento atrasado casa com a fatura certa, não com o mês dele", () => {
  /* Pagar em 05/01 a fatura de 24/12 é atraso de onze dias, e já aconteceu
     duas vezes aqui. Casando pelo mês do calendário, JANEIRO sairia como
     pago à mão: a fatura de dezembro voltaria a ser contada junto com o
     pagamento, e a de janeiro sumiria da projeção. */
  const S = estado([
    manual({ data: "2026-12-01", valor: 0 }),
    manual({ data: "2027-01-05", valor: 300000, desc: "Fatura Nubank", cat: "car" })
  ]);
  const pg = [
    imp({ data: "2026-12-10", valor: 300000, cat: "car", fatura: "2026-12" }),
    imp({ data: "2027-01-10", valor: 120000, cat: "car", fatura: "2027-01" })
  ];
  const dez = Core.monthSeries(S, pg, 2026, 11, "all");
  assert.ok(!dez.list.some(t => t.isFatura), "o agregado de dezembro sai");
  assert.deepEqual(dez.substituidas.map(t => t.isFatura), [true]);

  const jan = Core.monthSeries(S, pg, 2027, 0, "all");
  assert.ok(jan.list.some(t => t.isFatura), "o de janeiro FICA — ninguém o pagou");
  assert.deepEqual(jan.substituidas, []);
  assert.equal(jan.days[23].eout, 120000, "e vence no dia 24 de janeiro");
});

test("pagamento adiantado no mesmo mês casa com a fatura daquele mês", () => {
  /* O contrapeso: 20/01 está a 4 dias de 24/01 e a 27 de 24/12, então é
     adiantamento da fatura de janeiro — não atraso da de dezembro. */
  const S = estado([
    manual({ data: "2026-12-01", valor: 0 }),
    manual({ data: "2027-01-20", valor: 120000, desc: "Fatura Nubank", cat: "car" })
  ]);
  const pg = [
    imp({ data: "2026-12-10", valor: 300000, cat: "car", fatura: "2026-12" }),
    imp({ data: "2027-01-10", valor: 120000, cat: "car", fatura: "2027-01" })
  ];
  assert.ok(Core.monthSeries(S, pg, 2026, 11, "all").list.some(t => t.isFatura),
    "dezembro segue com o agregado");
  assert.ok(!Core.monthSeries(S, pg, 2027, 0, "all").list.some(t => t.isFatura),
    "janeiro é que foi pago");
});

test("sem pagamento manual, o agregado continua valendo", () => {
  /* O caso comum: a fatura que ainda não foi paga tem de aparecer na
     projeção, senão o mês parece mais folgado do que é. */
  const S = estado([manual({ data: "2026-10-01", valor: 0 })]);
  const pg = [imp({ data: "2026-10-10", valor: 66000, cat: "car", fatura: "2026-10" })];
  const ser = Core.monthSeries(S, pg, 2026, 9, "all");
  assert.ok(ser.list.some(t => t.isFatura), "o agregado entra");
  assert.deepEqual(ser.substituidas, [], "e nada é substituído");
  assert.equal(ser.days[23].eout, 66000, "no dia 24, o vencimento");
});

test("a fatura do Nubank em outra categoria continua sendo reconhecida", () => {
  /* Nos dados reais ela acaba em "Moradia", junto das outras contas do mês.
     Casando por categoria, a regra era inócua justamente onde precisava
     valer. Por isso o sinal é a descrição nomear o cartão. */
  const marco = manual({ data: "2026-10-01", valor: 0 });
  const pg = [imp({ data: "2026-10-10", valor: 66000, fatura: "2026-10" })];
  const sem = Core.balanceBefore(estado([marco]), pg, "2026-11-01", "all", false);
  const com = Core.balanceBefore(estado([marco,
    manual({ data: "2026-10-20", valor: 66000, desc: "Fatura Nubank", cat: "mor" })]),
    pg, "2026-11-01", "all", false);
  assert.equal(com, sem, "o agregado é a única cobrança, qualquer que seja a categoria");
});

test("a fatura de outro cartão não é engolida pelo agregado do Nubank", () => {
  /* "Fatura Master" em "Cartão de crédito" é exatamente o padrão que a
     regra por categoria procurava — e é dívida de um cartão que o app nem
     sincroniza. Descartá-la apagaria do saldo um cartão inteiro, em
     silêncio: pior que o problema que a regra veio resolver. */
  const S = estado([
    manual({ data: "2026-10-01", valor: 0 }),
    manual({ data: "2026-10-05", valor: 288000, desc: "Fatura Master", cat: "car" })
  ]);
  const pg = [imp({ data: "2026-10-10", valor: 66000, fatura: "2026-10" })];
  assert.equal(Core.balanceBefore(S, pg, "2026-11-01", "all", false), 100000 - 66000 - 288000,
    "a dívida do outro cartão continua descontando");
});

test("compra importada sem categoria mapeada não é tomada por pagamento de fatura", () => {
  /* `mapCategory` cai em "car" por padrão, então toda compra de cartão sem
     categoria conhecida chega com essa categoria. O que distingue o
     pagamento é estar fora da conta do cartão e não ser importado. */
  const S = estado([manual({ data: "2026-10-01", valor: 0 })]);
  const pg = [imp({ data: "2026-10-10", valor: 7000, cat: "car", fatura: "2026-10" })];
  /* Pelo saldo previsto, e não por `realNow`: a fatura vence em 24/10 e
     `realNow` só conta o que já aconteceu. */
  assert.equal(Core.balanceBefore(S, pg, "2026-11-01", "all", false), 93000,
    "a compra virou fatura e descontou uma vez");
});

/* ---------- texto ---------- */

test("o texto diz o gasto, os maiores itens e o orçamento", () => {
  const S = estado([
    manual({ data: "2026-10-14", valor: 3000, desc: "Feira" }),
    manual({ data: "2026-10-01", valor: 0 })
  ]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-10-15"));
  /* `Intl` separa "R$" do número com espaço NÃO separável (U+00A0), não com
     espaço comum — por isso `\s` e não " " nas comparações. */
  assert.match(t, /Ontem você gastou R\$\s30,00/);
  assert.match(t, /• 14\/10 Feira — R\$\s30,00/);
  assert.match(t, /Dá para gastar R\$\s.* por semana/);
  assert.match(t, /Menor saldo previsto/);
});

test("o texto nomeia o fim da janela, não 'o fim do mês'", () => {
  /* Com a janela passando de um mês, "até o fim do mês" mentiria sobre o
     prazo que o número cobre. */
  const S = estado([manual({ data: "2026-10-01", valor: 0 })]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-10-15"));
  assert.match(t, /por semana até 30\/11/);
});

test("o texto avisa quando não houve consumo", () => {
  /* "Gasto" seria impreciso num dia em que o AP saiu da conta: dinheiro
     saiu, consumo é que não houve. A palavra acompanha a do contador. */
  const t = Core.resumoTexto(Core.resumoDiario(estado([manual({ data: "2026-01-01" })]), [], "2026-10-15"));
  assert.match(t, /não houve consumo/i);
});

test("o texto troca o orçamento pelo aviso quando o saldo fica negativo", () => {
  const S = estado([manual({ data: "2026-10-20", valor: 200000 })]);
  const t = Core.resumoTexto(Core.resumoDiario(S, [], "2026-10-15"));
  assert.match(t, /Atenção.*negativo/);
  assert.ok(!t.includes("Dá para gastar"), "não faz sentido sugerir gasto no vermelho");
});

test("o texto lista os cinco últimos gastos, não só os de ontem", () => {
  const tx = [manual({ data: "2026-10-01", valor: 0 })];
  for (let i = 0; i < 8; i++) tx.push(manual({ data: "2026-10-14", valor: 1000 + i, desc: "Item " + i }));
  const t = Core.resumoTexto(Core.resumoDiario(estado(tx), [], "2026-10-15"));
  assert.match(t, /Últimos 5 gastos:/);
  assert.equal((t.match(/^• /gm) || []).length, 5, "a mensagem não pode virar um extrato");
});

test("os últimos gastos atravessam dias e trazem a data de cada um", () => {
  /* Ontem sem compra não deixa a mensagem sem linha: a última compra de dias
     atrás aparece com a data, que é o que denuncia dado velho. */
  const S = estado([
    manual({ data: "2026-10-12", valor: 1500, desc: "Padaria" }),
    manual({ data: "2026-10-11", valor: 9000, desc: "Mercado" }),
    manual({ data: "2026-10-01", valor: 0 })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.deepEqual(r.ultimos.map(u => u.desc), ["Padaria", "Mercado"], "mais recente primeiro");
  const t = Core.resumoTexto(r);
  assert.match(t, /Ontem não houve consumo/);
  assert.match(t, /• 12\/10 Padaria — R\$\s15,00/);
  assert.match(t, /• 11\/10 Mercado — R\$\s90,00/);
});

test("no mesmo dia, o gasto maior vem primeiro, e o futuro fica de fora", () => {
  const S = estado([
    manual({ data: "2026-10-14", valor: 500, desc: "Café" }),
    manual({ data: "2026-10-14", valor: 4000, desc: "Feira" }),
    manual({ data: "2026-10-20", valor: 7000, desc: "Futuro" }),
    manual({ data: "2026-10-01", valor: 0 })
  ]);
  const r = Core.resumoDiario(S, [], "2026-10-15");
  assert.deepEqual(r.ultimos.map(u => u.desc), ["Feira", "Café"]);
});

test("conta fixa, dívida e parcela antiga do cartão não entram nos últimos gastos", () => {
  const S = estado([
    manual({ data: "2026-10-14", valor: 180000, desc: "AP", rep: "m" }),
    manual({ data: "2026-10-14", valor: 36500, desc: "Emprestimo AP" }),
    manual({ data: "2026-10-13", valor: 2500, desc: "Feira" }),
    manual({ data: "2026-10-01", valor: 0 })
  ]);
  const pg = [imp({ data: "2026-10-14", valor: 9900, desc: "Loja 3/6", parcela: 3, total: 6 })];
  const r = Core.resumoDiario(S, pg, "2026-10-15");
  assert.deepEqual(r.ultimos.map(u => u.desc), ["Feira"]);
});

/* ---------- endpoint ---------- */

const RESUMO = path.join(__dirname, "..", "api", "resumo.js");
const envOriginal = { ...process.env };

function mkRes() {
  const r = { code: 0, body: null };
  r.status = c => { r.code = c; return r; };
  r.send = b => { r.body = b; return r; };
  r.json = o => { r.body = o; return r; };
  return r;
}
/* Dublê do supabase-js: devolve o app_state e as linhas de pluggy_tx. */
function instalaSupabase({ appState = null, linhas = [], erro = null } = {}) {
  let pagina = 0;
  require.cache[require.resolve("@supabase/supabase-js", { paths: [path.dirname(RESUMO)] })] = {
    id: "x", filename: "x", loaded: true,
    exports: {
      createClient: () => ({
        from: tabela => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => erro ? { data: null, error: erro } : { data: appState, error: null },
              order: () => ({
                range: async () => {
                  const todas = pagina === 0 ? linhas : [];
                  pagina++;
                  return { data: todas, error: null };
                }
              })
            })
          })
        })
      })
    }
  };
}
function carrega() {
  delete require.cache[require.resolve(RESUMO)];
  return require(RESUMO);
}

beforeEach(() => {
  process.env.AJE_RESUMO_SECRET = "s3gr3d0";
  process.env.AJE_USER_ID = "u1";
  process.env.SUPABASE_URL = "https://exemplo.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
});
afterEach(() => { process.env = { ...envOriginal }; });

test("endpoint recusa sem chave e com chave errada", async () => {
  instalaSupabase();
  const h = carrega();
  for (const query of [{}, { key: "" }, { key: "errada" }]) {
    const res = mkRes();
    await h({ query }, res);
    assert.equal(res.code, 403, JSON.stringify(query));
  }
});

test("endpoint aceita a chave no cabeçalho Authorization", async () => {
  instalaSupabase({ appState: null });
  const h = carrega();
  const ok = mkRes();
  await h({ query: {}, headers: { authorization: "Bearer s3gr3d0" } }, ok);
  assert.equal(ok.code, 200);
  for (const authorization of ["Bearer errada", "s3gr3d0", "Bearer ", "Basic s3gr3d0"]) {
    const res = mkRes();
    await h({ query: {}, headers: { authorization } }, res);
    assert.equal(res.code, 403, authorization);
  }
});

test("sem segredo configurado, nem chave vazia entra", async () => {
  delete process.env.AJE_RESUMO_SECRET;
  instalaSupabase({ appState: null });
  const h = carrega();
  for (const req of [{ query: {} }, { query: { key: "" } }, { query: {}, headers: { authorization: "Bearer " } }]) {
    const res = mkRes();
    await h(req, res);
    assert.equal(res.code, 403, JSON.stringify(req));
  }
});

test("endpoint usa o hoje de quem pergunta, não o relógio da Vercel", async () => {
  /* A função roda em UTC: às 22h de Brasília o relógio de lá já está no
     dia seguinte, e o "ontem" do resumo seria o dia de hoje. */
  instalaSupabase({
    appState: { data: estado([manual({ data: "2026-10-01", valor: 0 })]) },
    linhas: [{ transaction_id: "11111111-1111-1111-1111-111111111111", date: "2026-10-14",
      description: "iFood", amount_cents: 4590, tipo: "d", status: "POSTED",
      category_pluggy: "Restaurante", fatura: "2026-10" }]
  });
  const res = mkRes();
  await carrega()({ query: { hoje: "2026-10-15" }, headers: { authorization: "Bearer s3gr3d0" } }, res);
  assert.equal(res.body.hoje, "2026-10-15");
  assert.equal(res.body.ontem, "2026-10-14");
  assert.equal(res.body.gastos, 4590);
});

test("hoje inválido cai no relógio do servidor", async () => {
  instalaSupabase({ appState: { data: estado([manual({ data: "2026-10-01", valor: 0 })]) } });
  const h = carrega();
  for (const hoje of ["2026-02-31", "15/10/2026", "2026-10-15T00:00", "", ["2026-10-15"]]) {
    const res = mkRes();
    await h({ query: { key: "s3gr3d0", hoje } }, res);
    assert.equal(res.code, 200, JSON.stringify(hoje));
    assert.equal(res.body.hoje, Core.todayISO(), JSON.stringify(hoje));
  }
});

test("endpoint devolve o resumo e o texto pronto", async () => {
  instalaSupabase({
    appState: { data: estado([manual({ data: "2026-10-01", valor: 0 })]) },
    linhas: [{ transaction_id: "11111111-1111-1111-1111-111111111111", date: "2026-10-14",
      description: "iFood", amount_cents: 4590, tipo: "d", status: "POSTED",
      category_pluggy: "Restaurante", fatura: "2026-10" }]
  });
  const res = mkRes();
  await carrega()({ query: { key: "s3gr3d0" } }, res);
  assert.equal(res.code, 200);
  assert.equal(typeof res.body.texto, "string");
  assert.ok(res.body.texto.length > 0);
  assert.ok("menorSaldo" in res.body && "porSemana" in res.body);
});

test("endpoint aplica o dedup de pendentes antes de contar", async () => {
  /* A mesma transação gravada duas vezes (PENDING órfã + POSTED) dobraria o
     gasto do dia na mensagem. */
  const ontem = Core.addDays(Core.todayISO(), -1);
  const linha = (id, status) => ({ transaction_id: id, date: ontem,
    description: "Mercado", amount_cents: 10000, tipo: "d", status,
    category_pluggy: "Supermercado", fatura: ontem.slice(0, 7) });
  instalaSupabase({
    appState: { data: estado([manual({ data: "2020-01-01", valor: 0 })]) },
    linhas: [linha("aaaaaaaa-0000-0000-0000-000000000001", "POSTED"),
             linha("bbbbbbbb-0000-0000-0000-000000000002", "PENDING")]
  });
  const res = mkRes();
  await carrega()({ query: { key: "s3gr3d0" } }, res);
  assert.equal(res.body.gastos, 10000, "a pendente duplicada não pode somar");
});

test("sem estado gravado, o endpoint responde vazio em vez de inventar número", async () => {
  instalaSupabase({ appState: null });
  const res = mkRes();
  await carrega()({ query: { key: "s3gr3d0" } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.vazio, true);
  assert.equal(res.body.texto, "");
});

test("erro do banco vira 500 com a mensagem", async () => {
  instalaSupabase({ erro: new Error("RLS negou") });
  const res = mkRes();
  await carrega()({ query: { key: "s3gr3d0" } }, res);
  assert.equal(res.code, 500);
  assert.match(String(res.body), /RLS negou/);
});
