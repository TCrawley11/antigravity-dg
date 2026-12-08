import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type { DiagramPayload } from '../mcp/types.ts';

export interface HostCapabilities {
  message: boolean;
  modelContext: boolean;
  serverTools: boolean;
}

export interface HostBridge {
  readonly connected: boolean;
  readonly isInline: boolean;
  readonly capabilities: HostCapabilities;
  callTool<T>(name: string, args: Record<string, unknown>): Promise<T>;
  sendMessage(text: string): Promise<{ ok: boolean; error?: string }>;
  syncModelContext(text: string | null): Promise<void>;
  openFileInAuxPane(uri: string): Promise<boolean>;
  onPayload(cb: (payload: DiagramPayload) => void): void;
  onLoading(cb: (toolName: string) => void): void;
  onThemeChange(cb: (theme: 'dark' | 'light') => void): void;
  onSurfaceChange(cb: (isInline: boolean) => void): void;
}

const ToggleAuxPaneResult = z.object({ isError: z.boolean().optional() }).passthrough();

export async function createHostBridge(): Promise<HostBridge> {
  const payloadListeners: Array<(p: DiagramPayload) => void> = [];
  const loadingListeners: Array<(t: string) => void> = [];
  const themeListeners: Array<(theme: 'dark' | 'light') => void> = [];
  const surfaceListeners: Array<(inline: boolean) => void> = [];

  const emitPayload = (p: DiagramPayload) => {
    for (const cb of payloadListeners) cb(p);
  };
  const emitTheme = (theme: 'dark' | 'light') => {
    document.documentElement.dataset.theme = theme;
    for (const cb of themeListeners) cb(theme);
  };

  let connected = false;
  let isInline = false;
  let capabilities: HostCapabilities = { message: false, modelContext: false, serverTools: false };

  const inIframe = typeof window !== 'undefined' && window.parent !== window;
  const app = inIframe ? new App({ name: 'Diagram Studio', version: '0.1.0' }, {}) : null;

  const callTool = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    if (!app || !connected || !capabilities.serverTools) {
      throw new Error('Server tool calls are unavailable outside an MCP App host.');
    }
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError) {
      const firstText = result.content.find((c) => c.type === 'text');
      throw new Error(firstText && 'text' in firstText ? firstText.text : `Tool ${name} failed`);
    }
    if (result.structuredContent) {
      return result.structuredContent as T;
    }
    const textBlock = result.content.find((c) => c.type === 'text');
    if (textBlock && 'text' in textBlock) {
      return JSON.parse(textBlock.text) as T;
    }
    return {} as T;
  };

  if (app) {
    // Register all handlers BEFORE connect() so no initial notification is missed.
    app.ontoolinput = () => {
      for (const cb of loadingListeners) cb('loading');
    };

    app.ontoolresult = (result) => {
      const raw = result.structuredContent as DiagramPayload | undefined;
      if (!raw) return;
      if (raw.tooLarge && raw.id) {
        void callTool<DiagramPayload>('dg_app_load', {
          id: raw.id,
          workspace: raw.workspaceRoot,
        }).then(emitPayload);
        return;
      }
      emitPayload(raw);
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        emitTheme(ctx.theme === 'light' ? 'light' : 'dark');
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx.containerDimensions && 'maxHeight' in ctx.containerDimensions && ctx.containerDimensions.maxHeight) {
        const nextInline = ctx.containerDimensions.maxHeight <= 850;
        if (nextInline !== isInline) {
          isInline = nextInline;
          for (const cb of surfaceListeners) cb(isInline);
        }
      }
    };

    try {
      await app.connect();
      connected = true;
      const caps = app.getHostCapabilities();
      capabilities = {
        message: Boolean(caps?.message),
        modelContext: Boolean(caps?.updateModelContext),
        serverTools: Boolean(caps?.serverTools),
      };
      const ctx = app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        emitTheme(ctx.theme === 'light' ? 'light' : 'dark');
      } else {
        emitTheme('dark');
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx?.containerDimensions && 'maxHeight' in ctx.containerDimensions && ctx.containerDimensions.maxHeight) {
        isInline = ctx.containerDimensions.maxHeight <= 850;
      }
    } catch {
      connected = false;
      emitTheme('dark');
    }
  } else {
    emitTheme('dark');
  }

  return {
    get connected() {
      return connected;
    },
    get isInline() {
      return isInline;
    },
    get capabilities() {
      return capabilities;
    },
    callTool,
    async sendMessage(text: string) {
      if (!app || !connected || !capabilities.message) {
        return { ok: false, error: 'Message channel unavailable on this surface.' };
      }
      try {
        const res = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text }],
        });
        if (res && 'isError' in res && res.isError) {
          return { ok: false, error: 'The host rejected the message.' };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Failed to send message.' };
      }
    },
    async syncModelContext(text: string | null) {
      if (!app || !connected || !capabilities.modelContext) return;
      try {
        await app.updateModelContext({
          content: text ? [{ type: 'text', text }] : [],
        });
      } catch {
        // Non-fatal: host may decline context updates on non-conversation surfaces.
      }
    },
    async openFileInAuxPane(uri: string) {
      if (!app || !connected) return false;
      try {
        const res = await app.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri },
          },
          ToggleAuxPaneResult,
        );
        return !res.isError;
      } catch {
        return false;
      }
    },
    onPayload(cb) {
      payloadListeners.push(cb);
      // Support standalone HTML inspection via embedded #dg-data script if not inside MCP host.
      if (!connected) {
        const embedded = document.getElementById('dg-data');
        if (embedded?.textContent) {
          try {
            const parsed = JSON.parse(embedded.textContent) as DiagramPayload;
            queueMicrotask(() => cb(parsed));
          } catch {
            // Ignore malformed standalone fixture.
          }
        }
      }
    },
    onLoading(cb) {
      loadingListeners.push(cb);
    },
    onThemeChange(cb) {
      themeListeners.push(cb);
    },
    onSurfaceChange(cb) {
      surfaceListeners.push(cb);
    },
  };
}
