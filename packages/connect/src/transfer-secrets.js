// Keep these out of folder copies, including untracked files in Git projects.
// A project can still have secrets in its history or in unrelated source files.
export const privateFolders = ['.helm', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker'];
export const privateFiles = ['.npmrc', '.netrc', '.pypirc', 'id_rsa', 'id_ed25519', 'code_x25519', 'code_ed25519', 'kubeconfig', 'credentials.json', 'secrets.env'];
export const privatePath = path => path.split('/').some(part => privateFolders.includes(part) || privateFiles.includes(part));

const settings = /(?:^|\/)(?:(?:config|settings|application|appsettings|(?:docker-)?compose)(?:[.-][^/]*)?\.(?:json|ya?ml|toml|ini|properties)|\.git\/config|\.env\.(?:sample|example|template))$/i;
export const checkContents = (path, size) => size <= 1024 * 1024 && settings.test(path);

const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const credential = /\b(?:gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{40,}|sk-(?:proj-)?[a-zA-Z0-9_-]{32,})\b/;
const literal = /(?:^|[\s{"',-])(?:[a-z0-9]+[_.-]){0,5}(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?(?!example|placeholder|changeme|your[_-])[a-z0-9+_.!@%=-]{12,}/im;
const urlPassword = /(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^/\s:@]*:[^/\s@$]+@/i;

// Stop the whole transfer. Omitting a file on the return trip could look
// like a deletion. Never copy the matched value into an error or receipt.
export function checkSettings(path, data) {
  const text = data.toString('utf8');
  if (privateKey.test(text) || credential.test(text) || literal.test(text) || urlPassword.test(text)) {
    throw new Error('Check ' + path + ' for a password or private key. Move it to a private file before sending.');
  }
}
