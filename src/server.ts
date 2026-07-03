import "dotenv/config";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const PORT = Number(process.env.PORT ?? 8787);
const OBSIDIAN_API_KEY = process.env.OBSIDIAN_API_KEY;
const OBSIDIAN_BASE_URL = process.env.OBSIDIAN_BASE_URL ?? "https://127.0.0.1:27124";
const ALLOWED_PREFIX = process.env.ALLOWED_PREFIX ?? "AI-Context/";

if (!OBSIDIAN_API_KEY) {
  throw new Error("Missing OBSIDIAN_API_KEY in .env");
}

// Obsidian Local REST API usually uses a local/self-signed cert.
// This disables TLS verification only for this local proxy process.
// Do NOT use this pattern for random internet APIs.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

type SearchResult = {
  id: string;
  title: string;
  url: string;
};

function normalizePath(input: string): string {
  const decoded = decodeURIComponent(input).replace(/^\/+/, "");

  if (decoded.includes("..")) {
    throw new Error("Invalid path");
  }

  if (!decoded.startsWith(ALLOWED_PREFIX)) {
    throw new Error(`Path must start with ${ALLOWED_PREFIX}`);
  }

  if (!decoded.endsWith(".md")) {
    throw new Error("Only .md notes are allowed");
  }

  return decoded;
}

function obsidianUrl(path: string): string {
  return `${OBSIDIAN_BASE_URL}/vault/${encodeURIComponent(path)}`;
}

async function obsidianFetch(path: string): Promise<string> {
  const safePath = normalizePath(path);

  const response = await fetch(obsidianUrl(safePath), {
    headers: {
      Authorization: `Bearer ${OBSIDIAN_API_KEY}`,
      Accept: "text/markdown,text/plain,*/*"
    }
  });

  if (!response.ok) {
    throw new Error(`Obsidian read failed: ${response.status} ${response.statusText}`);
  }

  return await response.text();
}

async function listVaultFolder(folderPath: string): Promise<string[]> {
  const safeFolder = folderPath.replace(/^\/+/, "");

  if (!safeFolder.startsWith(ALLOWED_PREFIX.replace(/\/$/, ""))) {
    throw new Error(`Folder must start with ${ALLOWED_PREFIX}`);
  }

  if (safeFolder.includes("..")) {
    throw new Error("Invalid folder path");
  }

  const response = await fetch(`${OBSIDIAN_BASE_URL}/vault/${encodeURIComponent(safeFolder)}/`, {
    headers: {
      Authorization: `Bearer ${OBSIDIAN_API_KEY}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`Obsidian list failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  // Obsidian Local REST API commonly returns { files: [...] } for folder listing.
  const files = Array.isArray(data.files) ? data.files : [];

  return files
    .filter((file: unknown) => typeof file === "string")
    .map((file: string) => {
      if (file.startsWith(ALLOWED_PREFIX)) return file;
      return `${ALLOWED_PREFIX}${file}`.replace(/\/+/g, "/");
    })
    .filter((file: string) => file.endsWith(".md"));
}

function titleFromPath(path: string): string {
  return path.split("/").pop()?.replace(/\.md$/, "") ?? path;
}

async function searchNotes(query: string): Promise<SearchResult[]> {
  const files = await listVaultFolder(ALLOWED_PREFIX);
  const q = query.toLowerCase().trim();

  const results: SearchResult[] = [];

  for (const file of files) {
    try {
      const text = await obsidianFetch(file);
      const haystack = `${file}\n${text}`.toLowerCase();

      if (!q || haystack.includes(q)) {
        results.push({
          id: file,
          title: titleFromPath(file),
          url: `obsidian://open?path=${encodeURIComponent(file)}`
        });
      }
    } catch {
      // Ignore files that fail individually.
    }
  }

  return results.slice(0, 10);
}

const server = new McpServer({
  name: "obsidian-ai-context",
  version: "0.1.0"
});

server.tool(
  "search",
  "Search read-only Obsidian AI context notes. Use this when you need repo/product/architecture context from the user's curated Obsidian AI-Context folder. This tool cannot search the whole vault.",
  {
    query: z.string().describe("Search query, for example: auth, reset password, architecture, Zitadel, API contracts")
  },
  async ({ query }) => {
    const results = await searchNotes(query);

    const structuredContent = { results };

    return {
      structuredContent,
      content: [
        {
          type: "text",
          text: JSON.stringify(structuredContent)
        }
      ]
    };
  }
);

server.tool(
  "fetch",
  "Fetch one read-only Obsidian AI context note by ID/path returned from search. Use only for notes inside AI-Context.",
  {
    id: z.string().describe("The note path returned by search, for example AI-Context/MyApp/02-architecture.md")
  },
  async ({ id }) => {
    const safePath = normalizePath(id);
    const text = await obsidianFetch(safePath);

    const structuredContent = {
      id: safePath,
      title: titleFromPath(safePath),
      text,
      url: `obsidian://open?path=${encodeURIComponent(safePath)}`,
      metadata: {
        source: "obsidian",
        allowedPrefix: ALLOWED_PREFIX
      }
    };

    return {
      structuredContent,
      content: [
        {
          type: "text",
          text: JSON.stringify(structuredContent)
        }
      ]
    };
  }
);

server.tool(
  "list_context_notes",
  "List all markdown notes available in the curated Obsidian AI context folder. Use this when the user asks what context notes are available.",
  {},
  async () => {
    const files = await listVaultFolder(ALLOWED_PREFIX);

    const structuredContent = {
      notes: files.map((file) => ({
        id: file,
        title: titleFromPath(file),
        url: `obsidian://open?path=${encodeURIComponent(file)}`
      }))
    };

    return {
      structuredContent,
      content: [
        {
          type: "text",
          text: JSON.stringify(structuredContent)
        }
      ]
    };
  }
);

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  res.on("close", () => {
    transport.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.listen(PORT, () => {
  console.log(`Obsidian MCP proxy running on http://localhost:${PORT}`);
  console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
});