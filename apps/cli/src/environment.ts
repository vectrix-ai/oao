import { randomBytes, randomUUID } from "node:crypto";
import {
  createSetupFile,
  readOptionalSetupFile,
  readSetupFile,
} from "./setup-files.js";

export interface SetupState {
  readonly schemaVersion: 1;
  readonly setupId: string;
  readonly providerType?:
    "openrouter" | "openrouter-eu" | "openai" | "anthropic" | "xai" | "bedrock";
  readonly providerId?: string;
  readonly presetId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface LocalEnvironment {
  readonly values: Readonly<Record<string, string>>;
  readonly created: boolean;
  readonly encryptionKeyGenerated: boolean;
}

function parseDotEnv(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!key || rawValue === undefined) continue;
    values[key] = rawValue.replace(/^(['"])(.*)\1$/u, "$2").trim();
  }
  return values;
}

function validEncryptionKey(value: string): boolean {
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 32 && decoded.toString("base64") === value;
}

async function atomicWrite(
  root: string,
  name: ".env" | ".oao/setup-state.json",
  contents: string,
) {
  const { file } = await createSetupFile(root, name, contents);
  await file.close();
}

export async function ensureLocalEnvironment(
  repositoryRoot: string,
): Promise<LocalEnvironment> {
  const existing = await readOptionalSetupFile(repositoryRoot, ".env");
  const created = existing === undefined;
  let contents =
    existing ?? (await readSetupFile(repositoryRoot, ".env.example"));
  const before = parseDotEnv(contents);
  const existingKey = before.OAO_CREDENTIAL_ENCRYPTION_KEY;
  if (existingKey && !validEncryptionKey(existingKey)) {
    throw new Error(
      "Existing OAO_CREDENTIAL_ENCRYPTION_KEY is not a canonical base64-encoded 32-byte key; setup will not replace it",
    );
  }
  let encryptionKeyGenerated = false;
  if (!existingKey) {
    const generated = randomBytes(32).toString("base64");
    const pattern = /^OAO_CREDENTIAL_ENCRYPTION_KEY=.*$/mu;
    contents = pattern.test(contents)
      ? contents.replace(pattern, `OAO_CREDENTIAL_ENCRYPTION_KEY=${generated}`)
      : `${contents.trimEnd()}\nOAO_CREDENTIAL_ENCRYPTION_KEY=${generated}\n`;
    encryptionKeyGenerated = true;
  }
  if (created || encryptionKeyGenerated)
    await atomicWrite(repositoryRoot, ".env", contents);
  return {
    values: parseDotEnv(contents),
    created,
    encryptionKeyGenerated,
  };
}

/** Sets keys in .env, replacing their existing lines or appending them. */
export async function updateLocalEnvironment(
  repositoryRoot: string,
  updates: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  let contents = await readSetupFile(repositoryRoot, ".env");
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^\\s*${key}=.*$`, "gmu");
    contents = pattern.test(contents)
      ? contents.replace(pattern, () => line)
      : `${contents.trimEnd()}\n${line}\n`;
  }
  await atomicWrite(repositoryRoot, ".env", contents);
  return parseDotEnv(contents);
}

export async function loadSetupState(
  repositoryRoot: string,
): Promise<SetupState> {
  const contents = await readOptionalSetupFile(
    repositoryRoot,
    ".oao/setup-state.json",
  );
  if (contents === undefined) {
    return { schemaVersion: 1, setupId: randomUUID() };
  }
  const parsed = JSON.parse(contents) as Partial<SetupState>;
  if (parsed.schemaVersion !== 1 || typeof parsed.setupId !== "string") {
    throw new Error(".oao/setup-state.json has an unsupported format");
  }
  return parsed as SetupState;
}

export async function saveSetupState(
  repositoryRoot: string,
  state: SetupState,
): Promise<void> {
  await atomicWrite(
    repositoryRoot,
    ".oao/setup-state.json",
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

export { parseDotEnv, validEncryptionKey };
