export function GET() {
  const commit = process.env.GITHUB_SHA ?? 'local';

  if (commit !== 'local' && !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error('GITHUB_SHA must be a full lowercase Git commit SHA.');
  }

  return Response.json({ commit });
}
