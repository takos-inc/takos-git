export default {
  async fetch() {
    return new Response(JSON.stringify({ status: "ok", service: "takos-git" }), {
      headers: { "content-type": "application/json" },
    });
  },
  async scheduled() {},
};
