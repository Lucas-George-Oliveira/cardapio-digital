const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();
const menuRoutes = require("./routes/menuRoutes");
const mesaRoutes = require("./routes/mesaRoutes");

const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());

app.use("/api/menu", menuRoutes);
app.use("/api/mesas", mesaRoutes);

// Rota para carregar pedidos ativos no KDS ao abrir/recarregar o Balcão
app.get("/api/pedidos/ativos", async (req, res) => {
  try {
    const pedidos = await prisma.pedido.findMany({
      where: {
        status: { in: ["Pendente", "Preparo"] },
      },
      include: {
        mesa: true,
        itens: {
          include: { produto: true },
        },
      },
      orderBy: { criado_em: "asc" },
    });

    const formatados = pedidos.map((p) => ({
      id: p.id,
      mesa: p.mesa.numero,
      itens: p.itens,
      total: p.total,
      status: p.status,
      criado_em: p.criado_em,
    }));

    res.json(formatados);
  } catch (error) {
    console.error("Erro ao buscar pedidos ativos:", error);
    res.status(500).json({ error: "Erro ao buscar pedidos ativos" });
  }
});

const io = new Server(server, { cors: { origin: "*" } });

// Mapeia socket.id -> numeroMesa para evitar marcar mesa offline se houver 2 abas
const socketsMesas = new Map();
const getMesasOnline = () => Array.from(new Set(socketsMesas.values()));

// Busca chamados e contas em aberto no banco (evita perda ao recarregar /balcao)
const getChamadosAtivos = async () => {
  const mesasComChamado = await prisma.mesa.findMany({
    where: {
      status: { in: ["AGUARDANDO_GARCOM", "AGUARDANDO_CONTA"] },
    },
    include: {
      pedidos: {
        where: { status: { not: "Finalizado" } },
        include: { itens: { include: { produto: true } } },
      },
    },
  });

  return mesasComChamado.map((m) => {
    const totalComanda = m.pedidos.reduce(
      (acc, p) => acc + parseFloat(p.total || 0),
      0,
    );
    return {
      mesa: m.numero,
      tipo: m.status === "AGUARDANDO_CONTA" ? "CONTA" : "GARCOM",
      status: m.status,
      pedidos: m.pedidos,
      total: totalComanda,
    };
  });
};

io.on("connection", (socket) => {
  socket.emit("atualizacao_mesas_online", getMesasOnline());

  socket.on("registrar_mesa", (numeroMesa) => {
    const num = Number(numeroMesa);
    if (!num) return;

    socketsMesas.set(socket.id, num);
    socket.join(`sala_mesa_${num}`);
    io.emit("atualizacao_mesas_online", getMesasOnline());
  });

  socket.on("solicitar_mesas_online", async () => {
    socket.emit("atualizacao_mesas_online", getMesasOnline());
    const chamadosAtivos = await getChamadosAtivos();
    socket.emit("chamados_ativos", chamadosAtivos);
  });

  // 1. NOVO PEDIDO
  socket.on("novo_pedido", async (pedido) => {
    const numeroMesa = Number(pedido.mesa);
    console.log(`[WS] 🍔 PEDIDO: Mesa ${numeroMesa} (R$ ${pedido.total})`);

    try {
      const mesaDb = await prisma.mesa.findFirst({
        where: { numero: numeroMesa },
      });

      if (!mesaDb) {
        console.error(`[WS] ❌ Mesa ${numeroMesa} não encontrada no banco.`);
        return;
      }

      const pedidoCriado = await prisma.pedido.create({
        data: {
          total: parseFloat(pedido.total),
          status: "Pendente",
          mesa: { connect: { id: mesaDb.id } },
          itens: {
            create: pedido.itens.map((item) => ({
              quantidade: Number(item.quantidade),
              preco_unitario: parseFloat(item.produto.preco),
              observacao: item.observacao?.trim() || null,
              produto: { connect: { id: Number(item.produto.id) } },
            })),
          },
        },
        include: {
          itens: { include: { produto: true } },
        },
      });

      const pedidoFormatado = {
        id: pedidoCriado.id,
        mesa: numeroMesa,
        itens: pedidoCriado.itens,
        total: pedidoCriado.total,
        status: pedidoCriado.status,
        criado_em: pedidoCriado.criado_em,
      };

      console.log(`[WS] ✅ Pedido #${pedidoCriado.id} da Mesa ${numeroMesa} gravado!`);
      io.emit("novo_pedido", pedidoFormatado);
      io.to(`sala_mesa_${numeroMesa}`).emit("pedido_confirmado", pedidoFormatado);
    } catch (e) {
      console.error("\n❌ ERRO FATAL AO GRAVAR PEDIDO NO PRISMA:");
      console.error(e.message);
      console.error("------------------------------------------\n");
    }
  });

  // 2. ATUALIZAR STATUS DO PEDIDO (KDS)
  socket.on("atualizar_status_pedido", async ({ pedidoId, status }) => {
    try {
      const pedidoAtualizado = await prisma.pedido.update({
        where: { id: Number(pedidoId) },
        data: { status },
        include: { mesa: true },
      });

      io.emit("pedido_atualizado", {
        id: pedidoAtualizado.id,
        status: pedidoAtualizado.status,
      });

      io.to(`sala_mesa_${pedidoAtualizado.mesa.numero}`).emit("comanda_atualizada");
    } catch (error) {
      console.error("Erro ao atualizar status do pedido:", error);
    }
  });

  socket.on("chamar_garcom", async (dados) => {
    const numeroMesa = Number(dados.mesa);
    await prisma.mesa.updateMany({
      where: { numero: numeroMesa },
      data: { status: "AGUARDANDO_GARCOM" },
    });
    io.emit("novo_chamado", {
      mesa: numeroMesa,
      tipo: "GARCOM",
      hora: dados.hora,
      status: "AGUARDANDO_GARCOM",
    });
  });

  // 3. PEDIR CONTA
  socket.on("pedir_conta", async (dados) => {
    const numeroMesa = Number(dados.mesa);
    await prisma.mesa.updateMany({
      where: { numero: numeroMesa },
      data: { status: "AGUARDANDO_CONTA" },
    });

    const mesaDb = await prisma.mesa.findFirst({
      where: { numero: numeroMesa },
      include: {
        pedidos: {
          where: { status: { not: "Finalizado" } },
          include: { itens: { include: { produto: true } } },
        },
      },
    });

    const totalComanda =
      mesaDb && mesaDb.pedidos
        ? mesaDb.pedidos.reduce((acc, p) => acc + parseFloat(p.total || 0), 0)
        : 0;

    io.emit("novo_chamado", {
      mesa: numeroMesa,
      tipo: "CONTA",
      hora: dados.hora,
      status: "AGUARDANDO_CONTA",
      pedidos: mesaDb ? mesaDb.pedidos : [],
      total: totalComanda,
    });
  });

  socket.on("marcar_atendido", async ({ mesa }) => {
    const numeroMesa = Number(mesa);
    await prisma.mesa.updateMany({
      where: { numero: numeroMesa },
      data: { status: "LIVRE" },
    });
    io.emit("chamado_concluido", { mesa: numeroMesa });
    io.to(`sala_mesa_${numeroMesa}`).emit("liberar_botoes_atendimento");
  });

  // 4. FECHAR MESA
  socket.on("fechar_conta", async ({ mesa, incluirTaxaGarcom, totalFinal }) => {
    const numeroMesa = Number(mesa);
    console.log(
      `[WS] 💰 Fechando conta da Mesa ${numeroMesa}${
        totalFinal ? ` | Total: R$ ${Number(totalFinal).toFixed(2)} (10%: ${incluirTaxaGarcom ? "Sim" : "Não"})` : ""
      }.`,
    );

    const mesaDb = await prisma.mesa.findFirst({ where: { numero: numeroMesa } });
    if (mesaDb) {
      await prisma.pedido.updateMany({
        where: { mesa_id: mesaDb.id, status: { not: "Finalizado" } },
        data: { status: "Finalizado" },
      });
    }

    await prisma.mesa.updateMany({
      where: { numero: numeroMesa },
      data: { status: "LIVRE" },
    });

    io.emit("chamado_concluido", { mesa: numeroMesa });
    io.to(`sala_mesa_${numeroMesa}`).emit("conta_paga");
  });

  // 5. ATUALIZAR ESTOQUE EM TEMPO REAL
  socket.on("toggle_estoque", async ({ produtoId, disponivel }) => {
    try {
      await prisma.produto.update({
        where: { id: Number(produtoId) },
        data: { disponivel: Boolean(disponivel) },
      });
      io.emit("estoque_atualizado");
    } catch (error) {
      console.error("Erro ao atualizar estoque:", error);
    }
  });
});

const PORT = 3000;
server.listen(PORT, "0.0.0.0", () =>
  console.log(`🚀 Servidor na porta ${PORT}`),
);