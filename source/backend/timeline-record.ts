/** A readable projection of one saved record. The payload is never filtered or
 * rewritten; only the preview omits opaque replay data and redacted reasoning.
 */
export interface TimelineBlock {
  kind: string; title: string; text: string;
  contentIndex?: number; field?: string;
  handoff?: "assignment" | "context" | "result";
  image?: { mimeType: string; data: string };
  callId?: string; relatedItemId?: string;
}
export interface RecordPreview {
  kind: string; title: string; blocks: TimelineBlock[]; payload: unknown;
  at: string; isError?: boolean; callId?: string; relatedItemId?: string;
}
export function previewValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(previewValue);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key,
    /^(thinkingSignature|thoughtSignature|textSignature)$/.test(key) ? "[opaque provider metadata; see JSON payload]"
      : key === "thinking" && record.redacted === true ? "[redacted]"
      : key === "data" && record.type === "image" ? "[image data; see JSON payload]"
      : previewValue(child)]));
}
const json = (value: unknown) => JSON.stringify(previewValue(value), null, 2) ?? "";
const text = (value: unknown) => typeof value === "string" ? value : json(value);

/** Exactly one card per native entry. Content blocks keep their original array
 * indexes; other message fields are labeled separately, not invented messages.
 */
export function nativeItem(entry: any): RecordPreview {
  const blocks: TimelineBlock[] = [];
  const result: RecordPreview = { kind: "unknown", title: `Recorded Entry · ${entry.type}`,
    at: entry.timestamp, blocks, payload: entry };
  const add = (kind: string, title: string, body: unknown, extra: Partial<TimelineBlock> = {}) =>
    blocks.push({ kind, title, text: text(body), ...extra });
  if (entry.type === "custom_message" && entry.customType === "refainery-tool-loop-check") {
    result.kind = "extension";
    result.title = "Tool-only Loop Check";
    add("text", "Harness prompt", entry.content, { field: "content" });
    add("notice", "Consecutive tool-only rounds", entry.details?.rounds, { field: "details.rounds" });
  } else if (entry.type === "custom" && entry.customType === "refainery-scheduling") {
    result.kind = "extension";
    result.title = "Request Scheduling";
    add("notice", "Provider capacity and execution state", entry.data, { field: "data" });
  } else if (entry.type === "custom" && entry.customType === "refainery.model-failure") {
    result.kind = "extension";
    result.title = "Model Failure Diagnostics";
    result.isError = true;
    add("notice", "Content-free request and provider diagnostics", entry.data, { field: "data" });
  } else if (entry.type === "message" || entry.type === "custom_message") {
    const message = entry.type === "custom_message" ? { ...entry, role: "custom" } : entry.message;
    const role = message.role;
    const names: Record<string, string> = { user: "User-Role Input", system: "System Message",
      developer: "Developer Message (Recorded Role)", assistant: "Assistant Message",
      toolResult: `Tool Result · ${message.toolName ?? "unknown"}`, custom: `Extension Message · ${message.customType ?? "custom"}`,
      bashExecution: "Direct Shell Execution", branchSummary: "Branch Summary", compactionSummary: "Compaction Summary" };
    const kinds: Record<string, string> = { user: "user", system: "system", developer: "developer", assistant: "agent",
      toolResult: "tool-result", custom: "extension", bashExecution: "shell", branchSummary: "context", compactionSummary: "context" };
    result.kind = Object.hasOwn(kinds, role) ? kinds[role] : "unknown";
    result.title = Object.hasOwn(names, role) ? names[role] : `Recorded Role · ${role}`;
    result.isError = message.isError === true || ["error", "aborted"].includes(message.stopReason) ||
      message.cancelled === true || (role === "bashExecution" && typeof message.exitCode === "number" && message.exitCode !== 0);
    if (role === "toolResult") result.callId = message.toolCallId;
    const submitted = role === "toolResult" && message.toolName === "update_goal" &&
      !message.isError && message.details?.saved === true && typeof message.details?.report === "string";
    // Handoff data is a labeled projection of saved fields, never new speech.
    const handoff = (category: TimelineBlock["handoff"], title: string, body: unknown,
      field: string, contentIndex?: number) => {
      if (body !== undefined) add("handoff", title, body, { handoff: category, field,
        ...(contentIndex === undefined ? {} : { contentIndex }) });
    };
    const childReport = (value: any, field: string) => {
      if (!value || typeof value !== "object") return;
      handoff("result", "Child identity and outcome", {
        agentInstanceId: value.agentInstanceId, agent: value.agent,
        title: value.title, status: value.status,
      }, field);
      handoff("result", "Child objective", value.objective, `${field}.objective`);
      handoff("result", "Child report · agent-supplied evidence", value.report, `${field}.report`);
    };
    if (role === "custom" && message.customType === "refainery-child-result" && message.details?.result) {
      result.title = "Child report received · Harness event";
      childReport(message.details.result, "details.result");
    }
    if (role === "toolResult" && ["get_goal", "spawn_agent", "update_goal"].includes(message.toolName) && !submitted) {
      let value = message.details?.source === "harness-injection" ? message.details.result : message.details;
      if (!value || !Object.keys(value).length) {
        try { value = JSON.parse(message.content?.find((b: any) => b.type === "text")?.text); } catch { /* Historical/unstructured result. */ }
      }
      if (message.toolName === "get_goal" && typeof value?.objective === "string" && !message.isError) {
        result.title = "Goal context received";
        handoff("context", "Assigned objective", value.objective, "result.objective");
        handoff("context", "Goal identity and destination", {
          instanceId: value.instanceId, parentId: value.parentId,
          status: value.status, completionDestination: value.completionDestination,
        }, "result");
        handoff("context", "Original user request", value.originalRequest, "result.originalRequest");
        if (Array.isArray(value.childResults)) value.childResults.forEach((child: any, i: number) => childReport(child, `result.childResults[${i}]`));
        handoff("context", "Child report pagination", {
          totalChildResults: value.totalChildResults, nextChildOffset: value.nextChildOffset,
        }, "result");
      } else {
        result.title = message.toolName === "update_goal"
          ? message.isError ? "Goal submission failed" : "Goal submission response · inspect acknowledgment"
          : message.toolName === "spawn_agent" ? "Assignment acknowledgment" : "Goal context response";
        handoff(message.toolName === "get_goal" ? "context" : message.toolName === "spawn_agent" ? "assignment" : "result",
          result.title, value ?? message.content, "result");
      }
    }
    if (submitted) {
      result.title = `Submitted Goal Report · ${message.details.status}`;
      add("text", "Submitted Report", message.details.report, { field: "details.report" });
      add("notice", "Destination", message.details.completionDestination === "parent" ? "Returned to parent" : "Returned to user",
        { field: "details.completionDestination" });
    } else if (role === "bashExecution") {
      result.title += ` · ${message.cancelled ? "Cancelled" : typeof message.exitCode === "number" ? `Exit ${message.exitCode}` : "Exit Status Not Recorded"}`;
      add("shell", "Command and Output", `$ ${message.command ?? ""}\n${message.output ?? ""}`, { field: "command / output" });
      if (message.truncated) add("notice", "Output Truncated by Pi", "The saved output is truncated. Full-output paths are not web-served.", { field: "truncated" });
      if (message.excludeFromContext) add("notice", "Excluded from Model Context", "Still retained in saved history.", { field: "excludeFromContext" });
    } else if (["branchSummary", "compactionSummary"].includes(role)) {
      add("context", "Summary", message.summary, { field: "summary" });
    } else {
      const array = Array.isArray(message.content);
      const content = typeof message.content === "string" ? [{ type: "text", text: message.content }]
        : array ? message.content : [];
      for (const [index, block] of content.entries()) {
        const location = array ? { contentIndex: index } : { field: "content" };
        if (block?.type === "text") {
          // Keep the original result/event available without duplicating its
          // projected narrative in Conversation view.
          add((role === "toolResult" || role === "custom") && blocks.some(b => b.kind === "handoff") ? "raw" : "text", "Text", block.text, location);
        } else if (block?.type === "thinking") {
          add("reasoning", block.redacted ? "Reasoning · Redacted" : "Reasoning · Recorded",
            block.redacted ? "The provider marked this block as redacted. No reasoning is reconstructed."
              : block.thinking || "No visible reasoning text was recorded.", location);
        } else if (block?.type === "toolCall") {
          add("tool-call", `Tool Call · ${block.namespace ? `${block.namespace}.` : ""}${block.name}`,
            json(block.arguments), { ...location, callId: block.id,
              ...(["spawn_agent", "get_goal", "update_goal"].includes(block.name)
                ? { handoff: block.name === "spawn_agent" ? "assignment" as const : block.name === "get_goal" ? "context" as const : "result" as const } : {}) });
          const args = block.arguments;
          if (block.name === "spawn_agent") {
            handoff("assignment", "Assigned work · target agent", args?.kind, "arguments.kind", index);
            handoff("assignment", "Assignment title", args?.title, "arguments.title", index);
            handoff("assignment", "Exact assignment", args?.goal, "arguments.goal", index);
          } else if (block.name === "update_goal") {
            handoff("result", "Outcome submitted · acceptance pending", args?.status, "arguments.status", index);
            handoff("result", "Submitted report · acceptance pending", args?.report, "arguments.report", index);
          } else if (block.name === "get_goal") {
            handoff("context", "Goal context requested", args ?? {}, "arguments", index);
          }
        } else if (block?.type === "image") {
          const valid = /^(image\/(png|jpeg|gif|webp))$/.test(block.mimeType) &&
            typeof block.data === "string" && block.data.length > 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(block.data);
          add("image", "Image", valid ? block.mimeType : `Image format ${block.mimeType ?? "unknown"} is not safe to preview.`,
            { ...location, ...(valid ? { image: { mimeType: block.mimeType, data: block.data } } : {}) });
        } else {
          add("unknown", `Unrecognized Content · ${block?.type ?? "unknown"}`, json(block), location);
        }
      }
      for (const [field, title] of [["sections", "Prompt Sections"], ["toolsAdded", "Tools Added"],
        ["toolsRemoved", "Tools Removed"], ["nestedCalls", "Nested Tool Calls · Recorded Metadata"],
        ["diagnostics", "Provider Diagnostics"]]) {
        if (message[field] !== undefined) add(field === "nestedCalls" ? "nested-tool" : "fields", title, json(message[field]), { field });
      }
      if (["error", "aborted", "length", "deferred"].includes(message.stopReason)) {
        add("notice", `Stop Reason · ${message.stopReason[0].toUpperCase()}${message.stopReason.slice(1)}`, message.errorMessage ?? message.stopReason, { field: "stopReason / errorMessage" });
      }
      if (message.display === false) add("notice", "Hidden in Pi's Terminal", "This saved extension message remains visible here.", { field: "display" });
    }
    if (!blocks.length) add("notice", "Empty Content", "No readable content recorded.", { field: "content" });
  } else {
    const labels: Record<string, string> = { model_change: "Model Changed", thinking_level_change: "Reasoning Level Changed",
      usage: "Recorded Usage", compaction: "Context Compacted", context_edit: "Context Edited (Original History Retained)",
      branch_summary: "Branch Summary", custom: "Extension State", label: "Bookmark Changed", session_info: "Session Information" };
    const known = Object.hasOwn(labels, entry.type);
    result.kind = entry.type === "usage" ? "usage" : ["compaction", "context_edit", "branch_summary"].includes(entry.type)
      ? "context" : entry.type === "custom" ? "extension" : known ? "session" : "unknown";
    if (known) result.title = labels[entry.type];
    const values: Record<string, unknown> = {
      model_change: `${entry.provider} / ${entry.modelId}`, thinking_level_change: entry.thinkingLevel,
      usage: { kind: entry.kind, provider: entry.provider, model: entry.model, usage: entry.usage, note: entry.note },
      compaction: entry.summary, branch_summary: entry.summary,
      context_edit: { targetId: entry.targetId, replacement: entry.replacement },
      custom: { customType: entry.customType, data: entry.data },
      label: { targetId: entry.targetId, label: entry.label ?? null }, session_info: entry.name ?? "Unnamed session",
    };
    add(result.kind, result.title, Object.hasOwn(values, entry.type) ? values[entry.type] : json(entry));
  }
  return result;
}
