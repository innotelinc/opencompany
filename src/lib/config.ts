import path from "node:path";
import { crewlineHostFrom, parseFrameAncestors } from "@/lib/crewline";

/**
 * Runtime configuration. Read from the environment on every call so tests and
 * the worker process can override it without module-cache surprises.
 * Secrets are only ever read here, on the server.
 */
export function getConfig() {
  const num = (value: string | undefined, fallback: number) => {
    if (value === undefined || value.trim() === "") return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const bool = (value: string | undefined, fallback = false) => {
    if (value === undefined || value === "") return fallback;
    return value === "1" || value.toLowerCase() === "true";
  };

  const dataDir = path.resolve(process.env.OPENCOMPANY_DATA_DIR ?? ".data");
  const atheniqBaseUrl = (process.env.ATHENIQ_MCP_URL ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:mcp|atheniq\/action|atheniq)$/i, "")
    .replace(/\/+$/, "");
  const atheniqToken = process.env.ATHENIQ_MCP_TOKEN?.trim() ?? "";

  // Crewline-only mode. Setting CREWLINE_HOST (or CREWLINE_STANDALONE=1) turns
  // the console into the Crewline Company OS: Crewline branding, links on the
  // Crewline host, and only Crewline may frame the pages. Sign-in still follows
  // Authentik SSO when its three values are set; the local owner password is
  // only used when they are not.
  const crewlineHost = crewlineHostFrom(process.env.CREWLINE_HOST);
  const crewlineEnabled = Boolean(crewlineHost) || bool(process.env.CREWLINE_STANDALONE);
  const crewlineOrigin = crewlineHost ? `https://${crewlineHost}` : "";
  const crewlineAdminEmail = (
    process.env.CREWLINE_ADMIN_EMAIL?.trim() || "owner@crewline.local"
  ).toLowerCase();
  // Every absolute link (share links, MCP address, sign-out) uses the public
  // origin. Crewline mode never falls back to the old opencompany.innotel.site host.
  const publicUrl = (
    process.env.OPENCO_PUBLIC_URL?.trim() ||
    crewlineOrigin ||
    "https://opencompany.innotel.site"
  ).replace(/\/+$/, "");
  return {
    dataDir,
    dbPath: path.resolve(process.env.OPENCOMPANY_DB ?? path.join(dataDir, "opencompany.db")),
    ownerEmail: crewlineEnabled
      ? crewlineAdminEmail
      : (process.env.OPENCOMPANY_OWNER_EMAIL ?? "owner@openco.innotel.tech"),
    publicUrl,
    crewline: {
      enabled: crewlineEnabled,
      host: crewlineHost,
      origin: crewlineOrigin,
      frameAncestors: parseFrameAncestors(process.env.CREWLINE_FRAME_ANCESTORS),
      adminEmail: crewlineAdminEmail,
      adminPassword: process.env.CREWLINE_ADMIN_PASSWORD ?? "",
    },
    companySlug: process.env.OPENCOMPANY_COMPANY_SLUG ?? "northwind-studio",
    agentBackend: (process.env.OPENCOMPANY_AGENT_BACKEND ?? "deterministic").toLowerCase(),
    model: process.env.OPENCOMPANY_MODEL ?? "gpt-4.1-mini",
    // Empty by default. The gateway retires model routes (its old `agy/…`
    // antigravity connections expired), and a stale fallback is retried on
    // every run. Name fallbacks explicitly, or choose a model in
    // Administration → Model provider so the gateway catalogue is the source.
    modelFallbacks: (process.env.OPENCOMPANY_MODEL_FALLBACKS ?? "")
      .split(",")
      .map((model) => model.trim())
      .filter(Boolean),
    openai: {
      apiKey: process.env.OPENAI_API_KEY?.trim() ?? "",
      baseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    },
    deployment: {
      provider: (process.env.OPENCOMPANY_DEPLOY_PROVIDER ?? "none").toLowerCase(),
      vercel: {
        token: process.env.VERCEL_TOKEN?.trim() ?? "",
        projectId: process.env.VERCEL_PROJECT_ID?.trim() ?? "",
        teamId: process.env.VERCEL_TEAM_ID?.trim() ?? "",
        projectName: process.env.OPENCOMPANY_DEPLOY_NAME?.trim() || "opencompany-site",
      },
      // The deployment centre. One application, updated in place: no second copy,
      // no second database behind the same domain.
      coolify: {
        baseUrl: (process.env.COOLIFY_BASE_URL ?? process.env.COOLIFY_URL ?? "").replace(/\/+$/, ""),
        token: process.env.COOLIFY_TOKEN?.trim() ?? "",
        appUuid: (process.env.COOLIFY_APP_UUID ?? "").trim(),
        appName: process.env.COOLIFY_APP_NAME?.trim() || "opencompany",
      },
    },
    // Optional self-hosted integrations. Every one of these is off until its
    // address is set; the app keeps working without any of them.
    integrations: {
      // AthenIQ Institute through the atheniq-mcp bridge. The bridge holds the
      // institution admin token; this app only needs the bridge URL and bearer.
      atheniq: {
        baseUrl: atheniqBaseUrl,
        token: atheniqToken,
        timeoutMs: num(process.env.OPENCOMPANY_ATHENIQ_TIMEOUT_MS, 30_000),
        // When the bridge is configured, the AthenIQ staff roster and its
        // recurring autonomous operations routines are ensured on seed and
        // worker start. Set OPENCOMPANY_ATHENIQ_STAFF=0 to keep the roster off.
        staffEnabled:
          process.env.OPENCOMPANY_ATHENIQ_STAFF !== "0" && Boolean(atheniqBaseUrl && atheniqToken),
      },
      // OpenMausBot harness that can execute employee work. Same filesystem as
      // this app is required if its bots are to write deliverables here.
      openmaus: {
        baseUrl: (process.env.OPENMAUSBOT_URL ?? "").replace(/\/+$/, ""),
        token: process.env.OPENMAUSBOT_TOKEN?.trim() ?? "",
        timeoutMs: num(process.env.OPENCOMPANY_OPENMAUS_TIMEOUT_MS, 120_000),
        botPrefix: process.env.OPENCOMPANY_OPENMAUS_BOT_PREFIX?.trim() || "openco",
        // Bearer token OpenMaus bots present to /api/mcp and /api/openmaus/control.
        controlToken: (process.env.OPENMAUS_CONTROL_TOKEN ?? process.env.OPENCOMPANY_CONTROL_TOKEN ?? "").trim(),
        // The root controller employee (host control, full authority) is ensured
        // on seed and worker start. It turns on when the OpenMaus backend is active,
        // a control token is configured, or OPENCOMPANY_OPENMAUS_ROOT=1; set it to 0
        // to keep the grant off.
        rootEnabled:
          process.env.OPENCOMPANY_OPENMAUS_ROOT !== "0" &&
          (process.env.OPENCOMPANY_OPENMAUS_ROOT === "1" ||
            Boolean((process.env.OPENMAUS_CONTROL_TOKEN ?? process.env.OPENCOMPANY_CONTROL_TOKEN ?? "").trim()) ||
            (process.env.OPENCOMPANY_AGENT_BACKEND ?? "").toLowerCase() === "openmaus"),
        controllerName: process.env.OPENCOMPANY_OPENMAUS_CONTROLLER_NAME?.trim() || "OpenMaus",
        publicUrl,
      },
      // Voice: open-source TTS/STT over OpenAI-compatible HTTP. Speaches serves
      // Kokoro/Piper voices and faster-whisper; Chatterbox serves cloned voices.
      voice: {
        provider: (process.env.OPENCOMPANY_TTS_PROVIDER ?? "auto").toLowerCase(),
        baseUrl: (process.env.OPENCOMPANY_TTS_URL ?? "").replace(/\/+$/, ""),
        model: process.env.OPENCOMPANY_TTS_MODEL?.trim() ?? "",
        voice: process.env.OPENCOMPANY_TTS_VOICE?.trim() ?? "af_heart",
        // Deepgram Aura-2 realistic voices. Use a direct key when set, or the
        // existing OpenAI-compatible gateway (which serves deepgram/* models).
        deepgram: {
          apiKey: process.env.DEEPGRAM_API_KEY?.trim() ?? "",
          model: process.env.OPENCOMPANY_DEEPGRAM_MODEL?.trim() || "aura-2-orion-en",
          baseUrl: (process.env.OPENCOMPANY_DEEPGRAM_URL?.trim() || "https://api.deepgram.com/v1").replace(/\/+$/, ""),
        },
        // Telno voice: the Echo studio in the Telno estate (apps/echo) renders a
        // saved voice asynchronously over its API. The key is an Echo API key;
        // OPENCOMPANY_TTS_URL (or OPENCOMPANY_TELNO_TTS_URL) is the Echo address.
        telno: {
          baseUrl: (
            process.env.OPENCOMPANY_TELNO_TTS_URL?.trim() ||
            process.env.OPENCOMPANY_TTS_URL?.trim() ||
            "https://echo.innotel.tech"
          ).replace(/\/+$/, ""),
          apiKey: (process.env.OPENCOMPANY_TELNO_API_KEY ?? process.env.ECHO_API_KEY ?? "").trim(),
          engine: (process.env.OPENCOMPANY_TTS_MODEL?.trim() || "nano").toLowerCase(),
          voiceId: (process.env.OPENCOMPANY_TELNO_VOICE ?? process.env.OPENCOMPANY_TTS_VOICE ?? "").trim(),
          timeoutMs: num(process.env.OPENCOMPANY_TELNO_TIMEOUT_MS, 300_000),
          pollMs: num(process.env.OPENCOMPANY_TELNO_POLL_MS, 2_000),
        },
        sttProvider: (process.env.OPENCOMPANY_STT_PROVIDER ?? "speaches").toLowerCase(),
        sttBaseUrl: (process.env.OPENCOMPANY_STT_URL ?? process.env.OPENCOMPANY_TTS_URL ?? "").replace(/\/+$/, ""),
        sttModel: process.env.OPENCOMPANY_STT_MODEL?.trim() ?? "Systran/faster-whisper-base",
        timeoutMs: num(process.env.OPENCOMPANY_VOICE_TIMEOUT_MS, 60_000),
      },
      // CopilotKit Intelligence (self-hosted). When the API address, the
      // realtime gateway address and the project API key are all present, the
      // owner chat runs on the Intelligence v2 runtime (durable threads, runs,
      // memory). Without them the console keeps the local single-endpoint runtime.
      intelligence: {
        url: (process.env.INTELLIGENCE_API_URL ?? process.env.COPILOTKIT_INTELLIGENCE_URL ?? "").trim().replace(/\/+$/, ""),
        wsUrl: (process.env.INTELLIGENCE_GATEWAY_WS_URL ?? process.env.COPILOTKIT_INTELLIGENCE_WS_URL ?? "")
          .trim()
          .replace(/\/+$/, ""),
        apiKey: (process.env.CPK_INTELLIGENCE_API_KEY ?? process.env.COPILOTKIT_INTELLIGENCE_API_KEY ?? "").trim(),
        agentId: process.env.COPILOTKIT_INTELLIGENCE_AGENT_ID?.trim() || "opencompany",
      },
      // Desktop computers: one isolated container per bot, replacing a hosted
      // computer service. The Docker Engine API is called directly.
      desktop: {
        provider: (process.env.OPENCOMPANY_DESKTOP_PROVIDER ?? "none").toLowerCase(),
        dockerHost: process.env.OPENCOMPANY_DESKTOP_DOCKER_HOST?.trim() ?? "",
        image: process.env.OPENCOMPANY_DESKTOP_IMAGE?.trim() || "lscr.io/linuxserver/webtop:ubuntu-kde",
        prefix: process.env.OPENCOMPANY_DESKTOP_PREFIX?.trim() || "openco-desk",
        publicHost: process.env.OPENCOMPANY_DESKTOP_PUBLIC_HOST?.trim() ?? "",
        port: num(process.env.OPENCOMPANY_DESKTOP_PORT, 3000),
        memoryMb: num(process.env.OPENCOMPANY_DESKTOP_MEMORY_MB, 2048),
        cpus: num(process.env.OPENCOMPANY_DESKTOP_CPUS, 1),
      },
    },
    // Reaching the owner when a decision is waiting. The popup is the live
    // channel; these settings decide when an email takes over, where its link
    // points, and the secret that makes the link unforgeable.
    approvals: {
      secret: process.env.OPENCOMPANY_APPROVAL_SECRET?.trim() ?? "",
      baseUrl: (process.env.OPENCOMPANY_BASE_URL ?? process.env.OPENCO_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, ""),
      emailAfterSeconds: num(process.env.OPENCOMPANY_APPROVAL_EMAIL_AFTER_SECONDS, 120),
      linkTtlHours: num(process.env.OPENCOMPANY_APPROVAL_LINK_TTL_HOURS, 72),
    },
    // Database backups. Local retention is used by db:backup; the S3 settings
    // turn on the scheduled off-site copy and restore test in the container.
    backup: {
      keep: num(process.env.OPENCOMPANY_BACKUP_KEEP, 14),
      scheduleHours: num(process.env.OPENCOMPANY_BACKUP_SCHEDULE_HOURS, 24),
      retryMinutes: num(process.env.OPENCOMPANY_BACKUP_RETRY_MINUTES, 15),
      s3: {
        endpoint: process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT?.trim() ?? "",
        bucket: process.env.OPENCOMPANY_BACKUP_S3_BUCKET?.trim() ?? "",
        region: process.env.OPENCOMPANY_BACKUP_S3_REGION?.trim() || "us-east-1",
        accessKeyId: process.env.OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID?.trim() ?? "",
        secretAccessKey: process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY?.trim() ?? "",
        prefix: process.env.OPENCOMPANY_BACKUP_S3_PREFIX?.trim() || "opencompany/",
        pathStyle: bool(process.env.OPENCOMPANY_BACKUP_S3_PATH_STYLE, true),
        keep: num(process.env.OPENCOMPANY_BACKUP_S3_KEEP, 30),
        timeoutMs: num(process.env.OPENCOMPANY_BACKUP_S3_TIMEOUT_MS, 120_000),
      },
    },
    limits: {
      // The budget is yearly. It is measured monthly and adjusted quarterly on
      // performance; the older monthly variable is read as a yearly figure only
      // when it is the one that is set.
      annualBudgetCents:
        num(process.env.OPENCOMPANY_ANNUAL_BUDGET_CENTS, 0) || num(process.env.OPENCOMPANY_MONTHLY_BUDGET_CENTS, 0) * 12 || 100000,
      maxDelegationDepth: num(process.env.OPENCOMPANY_MAX_DELEGATION_DEPTH, 3),
      maxReviewRounds: num(process.env.OPENCOMPANY_MAX_REVIEW_ROUNDS, 2),
      maxAttempts: num(process.env.OPENCOMPANY_MAX_ATTEMPTS, 2),
      runTimeoutSeconds: num(process.env.OPENCOMPANY_RUN_TIMEOUT_SECONDS, 600),
      runLeaseSeconds: num(process.env.OPENCOMPANY_RUN_LEASE_SECONDS, 120),
      workerPollMs: num(process.env.OPENCOMPANY_WORKER_POLL_MS, 1500),
      browserEnabled: bool(process.env.OPENCOMPANY_BROWSER_ENABLED, false),
    },
  };
}

export type AppConfig = ReturnType<typeof getConfig>;

/** True when the configured backend can actually call a model. */
export function liveModelConfigured(): boolean {
  const config = getConfig();
  if (config.agentBackend === "openmaus") return config.integrations.openmaus.baseUrl.length > 0;
  return config.agentBackend === "llm" && config.openai.apiKey.length > 0;
}

/** Demo mode is the default: real files and checks, but no model calls. */
export function isSimulatedMode(): boolean {
  return !liveModelConfigured();
}
