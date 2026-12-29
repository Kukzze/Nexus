import Firecrawl from "@mendable/firecrawl-js";

// .env.example used to ship this value, so it is still in many .env.local files.
const PLACEHOLDER_API_KEY = "fc-replace_with_your_firecrawl_api_key";

let client: Firecrawl | null = null;

/**
 * Returns the Firecrawl client, or null when no API key is configured.
 *
 * The client is created on first use and not on import, because its constructor
 * throws without a key and that would take down every module that imports it.
 */
export const getFirecrawl = (): Firecrawl | null => {
  if (client) {
    return client;
  }

  const apiKey = process.env.FIRECRAWL_API_KEY?.trim();

  if (!apiKey || apiKey === PLACEHOLDER_API_KEY) {
    return null;
  }

  client = new Firecrawl({ apiKey });

  return client;
};
