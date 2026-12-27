import { describe, expect, it } from "bun:test";
import {
	hashPassword,
	passwordSignInEnabled,
	verifyPassword,
} from "../src/password";

describe("passwordSignInEnabled", () => {
	it("is off when unset, empty or false", () => {
		expect(passwordSignInEnabled(undefined)).toBe(false);
		expect(passwordSignInEnabled("")).toBe(false);
		expect(passwordSignInEnabled("false")).toBe(false);
	});

	it("is on only for true", () => {
		expect(passwordSignInEnabled("true")).toBe(true);
	});

	it("refuses any other value instead of guessing", () => {
		expect(() => passwordSignInEnabled("yes")).toThrow(/PASSWORD_SIGN_IN/);
	});
});

describe("password hashing", () => {
	it("stores an argon2id hash that verifies only the right password", async () => {
		const hash = await hashPassword("correct horse battery staple");

		expect(hash.startsWith("$argon2id$")).toBe(true);
		expect(
			await verifyPassword({ hash, password: "correct horse battery staple" }),
		).toBe(true);
		expect(await verifyPassword({ hash, password: "wrong password!" })).toBe(
			false,
		);
	});

	it("rejects a malformed hash instead of throwing", async () => {
		expect(await verifyPassword({ hash: "not-a-hash", password: "x" })).toBe(
			false,
		);
	});
});
