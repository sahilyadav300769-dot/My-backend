export default {
  async fetch(request, env) {
    if (!env.GEMINI_API_KEY) {
      return new Response("GEMINI_API_KEY secret set nahi hai.", { status: 500 });
    }
    return new Response("Backend live hai aur Gemini API key configured hai!", {
      status: 200
    });
  }
};
