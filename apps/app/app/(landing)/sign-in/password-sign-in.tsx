"use client";

import { signIn } from "@crm/auth/client";
import { Button } from "@crm/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "@crm/ui/components/field";
import { Input } from "@crm/ui/components/input";
import { Spinner } from "@crm/ui/components/spinner";
import { type FormEvent, useId, useState } from "react";
import { toast } from "sonner";

const TOO_MANY_ATTEMPTS = 429;

export function PasswordSignIn() {
	const emailId = useId();
	const passwordId = useId();
	const [pending, setPending] = useState(false);

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setPending(true);

		const form = new FormData(event.currentTarget);

		try {
			const { error } = await signIn.email({
				email: String(form.get("email") ?? ""),
				password: String(form.get("password") ?? ""),
				callbackURL: `${window.location.origin}/`,
			});

			if (!error) {
				window.location.assign("/");
				return;
			}

			toast.error(
				error.status === TOO_MANY_ATTEMPTS
					? "Too many attempts. Try again later."
					: "Wrong email or password.",
			);
		} catch {
			toast.error("Could not reach the sign-in service.");
		}

		setPending(false);
	}

	return (
		<form onSubmit={handleSubmit}>
			<FieldGroup>
				<Field>
					<FieldLabel htmlFor={emailId}>Email</FieldLabel>
					<Input
						autoComplete="username"
						id={emailId}
						name="email"
						required
						type="email"
					/>
				</Field>
				<Field>
					<FieldLabel htmlFor={passwordId}>Password</FieldLabel>
					<Input
						autoComplete="current-password"
						id={passwordId}
						name="password"
						required
						type="password"
					/>
				</Field>
				<Button className="w-full" disabled={pending} type="submit">
					{pending ? <Spinner data-icon="inline-start" /> : null}
					Sign in
				</Button>
			</FieldGroup>
		</form>
	);
}
