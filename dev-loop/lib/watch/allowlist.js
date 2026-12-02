// The gateway key is meant to be read-only; this is the second lock. Exactly one tool and five of its methods can ever
// go out, whatever the configuration says: every call passes `assertAllowed` in the MCP client before it is sent.
export const TOOL = 'pull_request_read';

// Logical read -> the gateway's `method` argument.
export const METHODS = Object.freeze({
  pr: 'get',
  reviews: 'get_reviews',
  comments: 'get_comments',
  reviewComments: 'get_review_comments',
  checkRuns: 'get_check_runs',
});

const ALLOWED_METHODS = new Set(Object.values(METHODS));

export class RefusedCall extends Error {}

export function assertAllowed(tool, args) {
  if (tool !== TOOL) throw new RefusedCall(`refused: tool "${tool}" is not ${TOOL}`);
  if (!ALLOWED_METHODS.has(args?.method)) throw new RefusedCall(`refused: method "${args?.method}" is not one of the five read methods`);
}
