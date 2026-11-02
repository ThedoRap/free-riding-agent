/** Ollama Cloud：API Key + OpenAI 兼容聊天。 */
export const ollama = {
  id: "ollama",
  label: "Ollama",
  family: "ollama",
  channel: "cloud",
  host: "ollama.com",
  auth: "bearer",
  chat: {
    baseUrl: "https://ollama.com/v1/chat/completions",
    format: "openai",
  },
  headers: {
    Accept: "application/json",
  },
};
