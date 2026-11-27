export const gufoBaseURL = "http://gufo-server:8080/v1";
export const gufoRegistryURL = `${gufoBaseURL}/models`;
export const gufoModel = "flash-next-q4";

/** Gufo reports the active context size, but not tools or token pricing. */
export async function fetchGufoCatalog(source: string, init?: RequestInit, fetcher = fetch) {
  if (source !== gufoRegistryURL) throw new Error("Unsupported Gufo registry source");
  const response = await fetcher(source, init);
  if (!response.ok) return response;
  const { data } = await response.json() as { data?: { id: string; context_length: number }[] };
  const model = data?.find(entry => entry.id === gufoModel);
  if (!model) throw new Error(`Gufo must serve ${gufoModel}`);
  return Response.json({ data: [{ id: model.id, context_length: model.context_length,
    supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" } }] });
}
