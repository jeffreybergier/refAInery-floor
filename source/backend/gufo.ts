export const gufoBaseURL = "http://gufo-server:8080/v1";
export const gufoRegistryURL = `${gufoBaseURL}/models`;

/** Gufo reports the active context size, but not tools or token pricing. The
 * configured model comes from model.json; a registry that stops serving it is
 * treated as unavailable rather than admitting an arbitrary served model. */
export async function fetchGufoCatalog(source: string, model: string, init?: RequestInit, fetcher = fetch) {
  if (source !== gufoRegistryURL) throw new Error("Unsupported Gufo registry source");
  if (!model) throw new Error("Gufo registry requires the configured model");
  const response = await fetcher(source, init);
  if (!response.ok) return response;
  const { data } = await response.json() as { data?: { id: string; context_length: number }[] };
  const served = data?.find(entry => entry.id === model);
  if (!served) throw new Error(`Gufo must serve ${model}`);
  return Response.json({ data: [{ id: served.id, context_length: served.context_length,
    supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0" } }] });
}
