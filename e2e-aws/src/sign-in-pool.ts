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

export interface SignInClient {
  readonly scopes: readonly string[];
  /** Undefined when the client names no flows, which gives it AWS's defaults. */
  readonly authFlows: readonly string[] | undefined;
}

export interface SignInPool {
  /** Whether an account's email address can change, which AWS fixes at the pool's creation. */
  readonly emailCanChange: boolean | undefined;
  /** What each sign-in client allows, by the client's name. */
  readonly clients: Readonly<Record<string, SignInClient>>;
}

export async function readSignInPool(userPoolId: string): Promise<SignInPool> {
  const client = new CognitoIdentityProviderClient({ region: regionFromUserPoolId(userPoolId) });
  const { UserPool } = await client.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
  const clients: Record<string, SignInClient> = {};
  for await (const page of paginateListUserPoolClients({ client }, { UserPoolId: userPoolId })) {
    for (const { ClientId, ClientName } of page.UserPoolClients ?? []) {
      const { UserPoolClient } = await client.send(
        new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId }),
      );
      clients[ClientName!] = {
        scopes: UserPoolClient?.AllowedOAuthScopes ?? [],
        authFlows: UserPoolClient?.ExplicitAuthFlows,
      };
    }
  }
  return {
    emailCanChange: UserPool?.SchemaAttributes?.find((a) => a.Name === "email")?.Mutable,
    clients,
  };
}
