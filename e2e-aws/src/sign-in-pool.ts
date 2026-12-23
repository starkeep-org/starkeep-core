/**
 * The bootstrap stack's sign-in pool as AWS runs it, read with the operator's
 * own credentials.
 */
import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  DescribeUserPoolCommand,
  paginateListUserPoolClients,
} from "@aws-sdk/client-cognito-identity-provider";
import { regionFromUserPoolId } from "@starkeep/admin-installer";

export interface SignInPool {
  /** Whether an account's email address can change, which AWS fixes at the pool's creation. */
  readonly emailCanChange: boolean | undefined;
  /** The scopes each sign-in client allows, by the client's name. */
  readonly clientScopes: Readonly<Record<string, readonly string[]>>;
}

export async function readSignInPool(userPoolId: string): Promise<SignInPool> {
  const client = new CognitoIdentityProviderClient({ region: regionFromUserPoolId(userPoolId) });
  const { UserPool } = await client.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
  const clientScopes: Record<string, readonly string[]> = {};
  for await (const page of paginateListUserPoolClients({ client }, { UserPoolId: userPoolId })) {
    for (const { ClientId, ClientName } of page.UserPoolClients ?? []) {
      const { UserPoolClient } = await client.send(
        new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId }),
      );
      clientScopes[ClientName!] = UserPoolClient?.AllowedOAuthScopes ?? [];
    }
  }
  return {
    emailCanChange: UserPool?.SchemaAttributes?.find((a) => a.Name === "email")?.Mutable,
    clientScopes,
  };
}
