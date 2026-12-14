import { axios } from "@pipedream/platform";

/**
 * Pipedream Node.js Step: Generate a clean Indian Railways summary with Groq AI.
 * Reference the previous step output via props or steps.<step_name>.$return_value.
 */
export default defineComponent({
  props: {
    groqApiKey: {
      type: "string",
      secret: true,
      label: "Groq API Key",
    },
    model: {
      type: "string",
      default: "openai/gpt-oss-20b",
      label: "Groq Model",
    },
    railwayData: {
      type: "object",
      label: "Railway Data (e.g. {{steps.fetch_railway_data.$return_value}})",
    },
  },
  async run({ $ }) {
    const response = await axios($, {
      method: "POST",
      url: "https://api.groq.com/openai/v1/chat/completions",
      headers: {
        Authorization: `Bearer ${this.groqApiKey}`,
        "Content-Type": "application/json",
      },
      data: {
        model: this.model,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "You are a concise Indian Railways assistant. Summarize live status, schedule highlights, and seat availability from the provided JSON.",
          },
          {
            role: "user",
            content: `Summarize this train data cleanly:\n${JSON.stringify(this.railwayData)}`,
          },
        ],
      },
    });

    return {
      summary: response?.choices?.[0]?.message?.content?.trim() || "Summary unavailable.",
      raw: response,
    };
  },
});
