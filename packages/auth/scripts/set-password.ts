// Creates an email + password account, or replaces its password.
// Usage: bun packages/auth/scripts/set-password.ts <email> [owner|admin|member] < password-file
// The password is read from stdin so it never lands in argv or shell history.
import { db } from "@crm/db";
import { auth } from "../src/auth";
import { isWorkspaceRole, WORKSPACE_ID } from "../src/organization";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../src/password";

const CREDENTIAL_PROVIDER_ID = "credential";

const [rawEmail, role = "member"] = process.argv.slice(2);
const email = rawEmail?.trim().toLowerCase();
if (!email || !isWorkspaceRole(role)) {
	console.error(
		"Usage: set-password.ts <email> [owner|admin|member] < password-file",
	);
	process.exit(1);
}

const password = (await Bun.stdin.text()).replace(/\r?\n$/, "");
if (
	password.length < PASSWORD_MIN_LENGTH ||
	password.length > PASSWORD_MAX_LENGTH
) {
	console.error(
		`The password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
	);
	process.exit(1);
}

const context = await auth.$context;
const hash = await context.password.hash(password);

const user =
	(await context.internalAdapter.findUserByEmail(email))?.user ??
	(await context.internalAdapter.createUser({
		email,
		name: email,
		emailVerified: true,
	}));

const credential = await db.account.findFirst({
	where: { userId: user.id, providerId: CREDENTIAL_PROVIDER_ID },
	select: { id: true },
});

if (credential) {
	await context.internalAdapter.updatePassword(user.id, hash);
} else {
	await context.internalAdapter.linkAccount({
		userId: user.id,
		providerId: CREDENTIAL_PROVIDER_ID,
		accountId: user.id,
		password: hash,
	});
}

await db.member.upsert({
	where: {
		organizationId_userId: { organizationId: WORKSPACE_ID, userId: user.id },
	},
	create: {
		id: crypto.randomUUID(),
		organizationId: WORKSPACE_ID,
		userId: user.id,
		role,
		createdAt: new Date(),
	},
	update: { role },
});

console.log(
	`${credential ? "Password replaced" : "Password set"} for ${email} (${role}).`,
);
await db.$disconnect();
