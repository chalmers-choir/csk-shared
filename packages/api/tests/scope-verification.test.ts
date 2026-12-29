import { test, expect } from "bun:test";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { createServiceVerifier, createDelegatedVerifier } from "../src";

const issuer = "https://hub.example/api/auth";
const resource = "https://api.example";

for (const delegated of [false, true]) {
  test(`authorize any signed scoped ${delegated ? "delegated" : "machine"} identity, optional pin remains strict`, async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwks_uri = issuer + "/keys";
    const jwk = await exportJWK(publicKey);
    const options = {
      fetch: async (url: string) =>
        Response.json(
          url === jwks_uri ? { keys: [jwk] } : { issuer, jwks_uri },
        ),
    };
    const scope = delegated ? "user:member.sample" : "api:sample.read";
    const access = { issuer, resource, scope };
    const factory = delegated ? createDelegatedVerifier : createServiceVerifier;
    const verify = factory(access, options);
    const pinned = factory({ ...access, clientId: "first" }, options);
    expect(() => factory({ ...access, clientId: "" }, options)).toThrow();
    const now = Math.floor(Date.now() / 1000);
    const issue = async (
      clientId: string,
      changes: Record<string, unknown> = {},
    ) =>
      "Bearer " +
      (await new SignJWT({
        iss: issuer,
        aud: resource,
        sub: delegated ? "member" : clientId,
        client_id: clientId,
        ...(delegated ? { sid: "session", act: { sub: clientId } } : {}),
        scope,
        iat: now,
        exp: now + 60,
        jti: "fixture",
        ...changes,
      })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .sign(privateKey));
    const expected = (clientId: string) =>
      delegated ? { userId: "member", clientId } : { clientId };
    expect(await verify(await issue("first"))).toEqual(expected("first"));
    expect(await verify(await issue("second", { azp: "second" }))).toEqual(
      expected("second"),
    );
    expect(await pinned(await issue("first"))).toEqual(expected("first"));
    await expect(pinned(await issue("second"))).rejects.toMatchObject({
      code: "invalid_token",
    });
    for (const changes of [
      { iss: "https://foreign.example" },
      { aud: "https://other.example" },
      { client_id: undefined },
      { client_id: "" },
      { client_id: 123 },
      { azp: "second" },
      { cnf: {} },
      ...(delegated
        ? [
            { sid: undefined },
            { act: undefined },
            { act: { sub: "second" } },
            { sub: "first" },
          ]
        : [
            { act: { sub: "first" }, sid: "session" },
            { sid: "session" },
            { sub: "second" },
          ]),
    ]) {
      await expect(verify(await issue("first", changes))).rejects.toMatchObject(
        { code: "invalid_token" },
      );
    }
    await expect(
      verify(await issue("first", { scope: scope + ".other" })),
    ).rejects.toMatchObject({ code: "insufficient_scope" });
  });
}
