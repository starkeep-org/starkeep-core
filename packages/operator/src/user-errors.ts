/** The refusals that the account actions of `users.ts` and `account-apps.ts` throw. */

/** A change the deployment's state forbids. admin-web answers it with 409. */
export class UserRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserRefusal";
  }
}

/** Bad input, such as an email that is not one. admin-web answers it with 400. */
export class UserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserInputError";
  }
}

/** No account has the email or username named. admin-web answers it with 400. */
export class UserNotFound extends UserInputError {
  constructor(ref: string) {
    super(`No account has the email or username "${ref}".`);
    this.name = "UserNotFound";
  }
}
