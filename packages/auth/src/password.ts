/** Shortest password the server accepts when an account is created. */
export const PASSWORD_MIN_LENGTH = 12;

/** Longest password accepted, so hashing cannot be abused with huge inputs. */
export const PASSWORD_MAX_LENGTH = 256;

/** Sign-in attempts allowed per client IP within one window. */
export const SIGN_IN_MAX_ATTEMPTS = 5;

/** Length of the sign-in rate-limit window, in seconds. */
export const SIGN_IN_WINDOW_SECONDS = 15 * 60;

/**
 * Header carrying the client IP for rate limiting. nginx sets it from the TCP
 * peer address and the app proxy forwards it, while it strips x-forwarded-for.
 */
export const CLIENT_IP_HEADER = "x-real-ip";

/** Path of the email + password sign-in endpoint in better-auth. */
export const PASSWORD_SIGN_IN_PATH = "/sign-in/email";

const ARGON2_ALGORITHM = "argon2id";

/**
 * Reads PASSWORD_SIGN_IN: "true" turns email + password sign-in on for this
 * deployment, "false" or unset keeps it off. Any other value stops the boot.
 */
export function passwordSignInEnabled(
	value: string | undefined = process.env.PASSWORD_SIGN_IN,
): boolean {
	if (value === undefined || value === "" || value === "false") return false;
	if (value === "true") return true;
	throw new Error(
		`PASSWORD_SIGN_IN must be "true" or "false" (got "${value}").`,
	);
}

export function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: ARGON2_ALGORITHM });
}

export function verifyPassword({
	hash,
	password,
}: {
	hash: string;
	password: string;
}): Promise<boolean> {
	return Bun.password.verify(password, hash).catch(() => false);
}
