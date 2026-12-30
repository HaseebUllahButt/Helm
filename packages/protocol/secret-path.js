/** Files that usually hold passwords or keys. Helm lists them. It never sends their text and never picks them for a commit. */
const SECRET = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|[^/]*\.(pem|key|p12|pfx|keystore|jks))$/i;
export const isSecretPath = (path) => SECRET.test(path) && !/\.(example|sample|template)$/i.test(path);
