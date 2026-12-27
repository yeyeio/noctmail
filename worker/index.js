export default {
  async email(message, env, ctx) {
    try {
      const raw = await new Response(message.raw).text();
      const payload = {
        to: message.to,
        from: message.from,
        subject: message.headers.get("subject") || "(No Subject)",
        raw,
      };
      const res = await fetch(env.WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Secret": env.WEBHOOK_SECRET,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.error(`Webhook failed (${res.status}): ${errText}`);
      }
    } catch (err) {
      console.error("Email worker error:", err?.stack || err);
    }
  },
};
