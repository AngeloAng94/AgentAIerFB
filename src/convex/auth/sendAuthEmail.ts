import axios from "axios";
import { RandomReader, generateRandomString } from "@oslojs/crypto/random";

/**
 * Shared auth-email transport — one sender for every verification code this
 * deployment issues (sign-in codes, password reset, email verification).
 *
 * The sender credential is read from the Convex deployment environment
 * (`VLY_EMAIL_API_KEY`) at call time via `process.env`. It is never inlined in
 * source, never returned to the client and never logged: only the API-key
 * header of the outbound request carries it.
 */
const SENDER_ENDPOINT = "https://auth.freebuff.app/send_otp";

const random: RandomReader = {
  read(bytes: Uint8Array) {
    crypto.getRandomValues(bytes);
  },
};

/** A cryptographically random numeric code (6 digits by default). */
export function generateNumericCode(length = 6): string {
  return generateRandomString(random, "0123456789", length);
}

/**
 * Read the sender credential.
 * Fails loudly when the deployment is missing it, rather than sending nothing.
 */
export function readSenderKey(): string {
  const key = process.env.VLY_EMAIL_API_KEY;
  if (!key) {
    throw new Error(
      "AUTH_EMAIL_NOT_CONFIGURED: VLY_EMAIL_API_KEY is not set for this deployment",
    );
  }
  return key;
}

/** Deliver one verification code. Errors are sanitized (never leak the key). */
export async function sendAuthEmail({
  email,
  code,
}: {
  email: string;
  code: string;
}): Promise<void> {
  const apiKey = readSenderKey();
  try {
    await axios.post(
      SENDER_ENDPOINT,
      {
        to: email,
        otp: code,
        appName: process.env.VLY_APP_NAME || "a freebuff.com application",
      },
      {
        headers: {
          "x-api-key": apiKey,
        },
      },
    );
  } catch (error) {
    // Sanitized on purpose: the raw axios error serializes its request config,
    // which would expose the API-key header. Never surface or log key material.
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    throw new Error(
      status
        ? `AUTH_EMAIL_SEND_FAILED: the verification email provider answered ${status}`
        : "AUTH_EMAIL_SEND_FAILED: the verification email provider could not be reached",
    );
  }
}
