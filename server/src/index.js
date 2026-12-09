import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import pg from "pg";
import { Bot, InlineKeyboard } from "grammy";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || "");
const MINI_APP_URL = process.env.MINI_APP_URL || "";

// 1. Пойгоҳи додаҳо (Supabase PostgreSQL)
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// 2. Пур кардани категорияҳо ва намунаи маҳсулот (агар база холӣ бошад)
async function seedIfEmpty() {
  const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM products");
  if (rows[0].count > 0) return;

  const cats = [
    ["Уход за лицом", "face", 1],
    ["Макияж", "makeup", 2],
    ["Парфюмерия", "perfume", 3],
    ["Уход за волосами", "hair", 4],
  ];
  for (const [name, slug, sort] of cats) {
    await pool.query(
      "INSERT INTO categories (name, slug, sort_order) VALUES ($1, $2, $3) ON CONFLICT (slug) DO NOTHING",
      [name, slug, sort]
    );
  }
  const catRows = (await pool.query("SELECT id, slug FROM categories")).rows;
  const catMap = Object.fromEntries(catRows.map((c) => [c.slug, c.id]));

  const sampleProducts = [
    [catMap.face, "Увлажняющая сыворотка с гиалуроновой кислотой", "Глубокое увлажнение и сияние кожи на весь день, 30 мл.", 145, "https://images.unsplash.com/photo-1620916566398-39f1143ab7ef?w=600", 15],
    [catMap.face, "Ночной восстанавливающий крем", "Питает и разглаживает кожу во время сна, 50 мл.", 180, "https://images.unsplash.com/photo-1570194065650-d99fb4b38b15?w=600", 10],
    [catMap.makeup, "Матовая помада Velvet Rose", "Стойкий бархатный финиш без сухости губ.", 95, "https://images.unsplash.com/photo-1586495777744-4413f21062fa?w=600", 20],
    [catMap.makeup, "Тональный крем Silk Glow SPF 30", "Лёгкое покрытие с естественным сиянием.", 210, "https://images.unsplash.com/photo-1596462502278-27bfdc403348?w=600", 12],
    [catMap.perfume, "Парфюмерная вода Flora Bloom", "Нежный цветочный аромат с нотами жасмина и ванили, 50 мл.", 390, "https://images.unsplash.com/photo-1541643600914-78b084683601?w=600", 8],
    [catMap.hair, "Аргановое масло для блеска волос", "Восстанавливает сухие кончики и защищает при укладке, 100 мл.", 160, "https://images.unsplash.com/photo-1526947425960-945c6e72858f?w=600", 14],
  ];

  for (const p of sampleProducts) {
    await pool.query(
      "INSERT INTO products (category_id, name, description, price, image_url, stock) VALUES ($1,$2,$3,$4,$5,$6)",
      p
    );
  }
}

// 3. Санҷиши имзои Telegram initData
function verifyTelegramInitData(initData, maxAgeSeconds = 86400) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const expectedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const hashBuf = Buffer.from(hash, "hex");
  const expectedBuf = Buffer.from(expectedHash, "hex");
  if (hashBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(hashBuf, expectedBuf)) {
    return null;
  }

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > maxAgeSeconds) {
    return null;
  }

  const userRaw = params.get("user");
  return userRaw ? JSON.parse(userRaw) : null;
}

// 4. Боти Telegram (grammY)
const bot = new Bot(BOT_TOKEN);

const hasHttpsUrl = MINI_APP_URL.startsWith("https://") && !MINI_APP_URL.includes("example.com");

bot.command("start", async (ctx) => {
  const kb = new InlineKeyboard();
  if (hasHttpsUrl) kb.webApp("Магазин", MINI_APP_URL).row();
  kb.text("Мои заказы", "my_orders");

  await ctx.reply(
    "Здравствуйте! Это Beauty Glow.\n\n" +
      "Откройте магазин — каталог косметики, корзина и оформление внутри приложения. " +
      "Статусы заказов придут сюда.",
    { reply_markup: kb }
  );
});

bot.callbackQuery("my_orders", async (ctx) => {
  await ctx.answerCallbackQuery();
  const { rows: orders } = await pool.query(
    "SELECT id, status, total_amount, created_at FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT 10",
    [ctx.from.id]
  );

  if (orders.length === 0) {
    const kb = new InlineKeyboard();
    if (hasHttpsUrl) kb.webApp("Магазин", MINI_APP_URL);
    await ctx.reply("Здесь пока нет заказов. Оформите заказ в магазине — статусы будут приходить сюда.", {
      reply_markup: kb,
    });
    return;
  }

  const statusLabels = {
    new: "Новый",
    confirmed: "Подтверждён",
    shipping: "В пути",
    completed: "Доставлен",
    cancelled: "Отменён",
  };

  const lines = orders.map(
    (o) => `Заказ #${o.id} — ${statusLabels[o.status] || o.status} (${o.total_amount} TJS)`
  );
  await ctx.reply(lines.join("\n"));
});

// 5. Сервери Fastify
const fastify = Fastify({ logger: false });

fastify.register(fastifyStatic, {
  root: path.resolve(__dirname, "../../public"),
  prefix: "/",
});

async function requireUser(request, reply) {
  const initData = request.headers["x-telegram-init-data"] || request.body?.initData;
  const tgUser = verifyTelegramInitData(initData);
  if (!tgUser) {
    reply.code(401).send({ error: "Откройте приложение через Telegram" });
    return null;
  }
  await pool.query(
    `INSERT INTO users (id, first_name, last_name, username, photo_url, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (id) DO UPDATE SET
       first_name = EXCLUDED.first_name,
       last_name = EXCLUDED.last_name,
       username = EXCLUDED.username,
       photo_url = EXCLUDED.photo_url,
       updated_at = NOW()`,
    [tgUser.id, tgUser.first_name || "", tgUser.last_name || "", tgUser.username || "", tgUser.photo_url || ""]
  );
  return { ...tgUser, is_admin: String(tgUser.id) === ADMIN_ID };
}

fastify.post("/api/auth", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  return { user };
});

fastify.get("/api/catalog", async (request) => {
  const { category, q } = request.query;
  const categories = (await pool.query("SELECT * FROM categories ORDER BY sort_order, id")).rows;

  let sql = `SELECT p.*, c.name AS category_name, c.slug AS category_slug
             FROM products p
             LEFT JOIN categories c ON c.id = p.category_id
             WHERE p.is_active = TRUE`;
  const params = [];

  if (category && category !== "all") {
    params.push(category);
    sql += ` AND c.slug = $${params.length}`;
  }
  if (q && q.trim()) {
    params.push(`%${q.trim()}%`);
    sql += ` AND (p.name ILIKE $${params.length} OR p.description ILIKE $${params.length})`;
  }
  sql += " ORDER BY p.id DESC";

  const products = (await pool.query(sql, params)).rows;
  return { categories, products };
});

fastify.get("/api/cart", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { rows } = await pool.query(
    `SELECT ci.product_id, ci.quantity, p.name, p.price, p.image_url, p.stock
     FROM cart_items ci
     JOIN products p ON p.id = ci.product_id
     WHERE ci.user_id = $1 AND p.is_active = TRUE
     ORDER BY ci.id`,
    [user.id]
  );
  return { items: rows };
});

fastify.post("/api/cart", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { productId, quantity } = request.body || {};
  if (quantity <= 0) {
    await pool.query("DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2", [user.id, productId]);
  } else {
    await pool.query(
      `INSERT INTO cart_items (user_id, product_id, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [user.id, productId, quantity]
    );
  }
  return { ok: true };
});

fastify.post("/api/orders", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { phone, address, payment_method = "cash" } = request.body || {};
  if (!phone || !address) {
    return reply.code(400).send({ error: "Укажите телефон и адрес доставки" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: cart } = await client.query(
      `SELECT ci.product_id, ci.quantity, p.name, p.price, p.stock
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       WHERE ci.user_id = $1 AND p.is_active = TRUE`,
      [user.id]
    );
    if (cart.length === 0) {
      await client.query("ROLLBACK");
      return reply.code(400).send({ error: "Корзина пуста" });
    }

    let total = 0;
    for (const item of cart) {
      const upd = await client.query(
        "UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING id",
        [item.quantity, item.product_id]
      );
      if (upd.rowCount === 0) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: `Недостаточно товара: ${item.name}` });
      }
      total += Number(item.price) * item.quantity;
    }

    const orderRes = await client.query(
      `INSERT INTO orders (user_id, total_amount, phone, address, payment_method)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [user.id, total, phone, address, payment_method]
    );
    const order = orderRes.rows[0];

    for (const item of cart) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, product_name, price, quantity)
         VALUES ($1, $2, $3, $4, $5)`,
        [order.id, item.product_id, item.name, item.price, item.quantity]
      );
    }
    await client.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    await client.query("COMMIT");

    const itemsText = cart.map((i) => `• ${i.name} × ${i.quantity} = ${Number(i.price) * i.quantity} TJS`).join("\n");
    if (ADMIN_ID) {
      bot.api
        .sendMessage(
          ADMIN_ID,
          `🛍 Новый заказ #${order.id}\n` +
            `Покупатель: ${user.first_name} ${user.username ? `(@${user.username})` : ""}\n` +
            `Телефон: ${phone}\nАдрес: ${address}\n\n${itemsText}\n\nИтого: ${total} TJS`
        )
        .catch(() => {});
    }
    bot.api
      .sendMessage(user.id, `✅ Заказ #${order.id} принят на сумму ${total} TJS!\nСтатус заказа будет приходить сюда.`)
      .catch(() => {});

    return { order };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

fastify.get("/api/orders", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { rows } = await pool.query(
    `SELECT o.*, COALESCE(json_agg(oi.*) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1
     GROUP BY o.id
     ORDER BY o.id DESC`,
    [user.id]
  );
  return { orders: rows };
});

// Админ-панел
fastify.get("/api/admin/orders", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user || !user.is_admin) return reply.code(403).send({ error: "Нет доступа" });
  const { rows } = await pool.query(
    `SELECT o.*, u.first_name, u.username,
            COALESCE(json_agg(oi.*) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
     FROM orders o
     LEFT JOIN users u ON u.id = o.user_id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     GROUP BY o.id, u.id
     ORDER BY o.id DESC LIMIT 50`
  );
  return { orders: rows };
});

fastify.patch("/api/admin/orders/:id", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user || !user.is_admin) return reply.code(403).send({ error: "Нет доступа" });
  const { status } = request.body || {};
  const { rows } = await pool.query("UPDATE orders SET status = $1 WHERE id = $2 RETURNING *", [
    status,
    request.params.id,
  ]);
  if (rows[0]) {
    const labels = {
      new: "Новый",
      confirmed: "Подтверждён",
      shipping: "В пути",
      completed: "Доставлен",
      cancelled: "Отменён",
    };
    bot.api
      .sendMessage(rows[0].user_id, `📦 Статус заказа #${rows[0].id} изменён: ${labels[status] || status}`)
      .catch(() => {});
  }
  return { order: rows[0] };
});

fastify.post("/api/admin/products", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user || !user.is_admin) return reply.code(403).send({ error: "Нет доступа" });
  const { category_id, name, description, price, image_url, stock } = request.body || {};
  const { rows } = await pool.query(
    `INSERT INTO products (category_id, name, description, price, image_url, stock)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [category_id || null, name, description || "", price, image_url, stock ?? 10]
  );
  return { product: rows[0] };
});

fastify.put("/api/admin/products/:id", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user || !user.is_admin) return reply.code(403).send({ error: "Нет доступа" });
  const { category_id, name, description, price, image_url, stock } = request.body || {};
  const { rows } = await pool.query(
    `UPDATE products SET category_id=$1, name=$2, description=$3, price=$4, image_url=$5, stock=$6
     WHERE id=$7 RETURNING *`,
    [category_id || null, name, description || "", price, image_url, stock, request.params.id]
  );
  return { product: rows[0] };
});

fastify.delete("/api/admin/products/:id", async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user || !user.is_admin) return reply.code(403).send({ error: "Нет доступа" });
  await pool.query("UPDATE products SET is_active = FALSE WHERE id = $1", [request.params.id]);
  return { ok: true };
});

await seedIfEmpty();
await fastify.listen({ port: PORT, host: "0.0.0.0" });
console.log(`Server running on http://localhost:${PORT}`);

if (hasHttpsUrl) {
  await bot.api.setChatMenuButton({
    menu_button: { type: "web_app", text: "Магазин", web_app: { url: MINI_APP_URL } },
  });
}
bot.start();