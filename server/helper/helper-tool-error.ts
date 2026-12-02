import { AppError, asAppError, HelperToolError } from '../app-errors.js';
import { HelperResourceBatchError } from './helper-resource-batch.js';
import { HelperResourcePatchError } from './helper-resource-patch-error.js';
import { HttpError } from '../request-validation.js';

export function helperToolError(thrown: unknown, readOnly: boolean, toolName: string) {
  const error = asAppError(thrown);
  const batch = error instanceof HelperResourceBatchError ? error : undefined;
  const cause = asAppError(batch?.cause ?? error);
  const patch = cause instanceof HelperResourcePatchError ? cause : undefined;
  const message = error instanceof Error ? error.message : 'HELPER_TOOL_FAILED';
  const status = error instanceof HttpError ? error.statusCode : undefined;
  // SQLite uses ERR_SQLITE_ERROR for both user mistakes and authorization failures.
  const isDbQuery = toolName === 'db_query' || toolName === 'db.query';
  const unknownSqlColumn = readOnly && isDbQuery && /^no such column: [^\r\n]+$/u.test(message);
  const invalidSql =
    readOnly &&
    isDbQuery &&
    /^(no such (table|function): [^\r\n]+|near "[^\r\n]*": syntax error|incomplete input)$/u.test(
      message
    );
  const code = unknownSqlColumn
    ? 'DATA_SQL_UNKNOWN_COLUMN'
    : invalidSql
      ? 'DATA_SQL_INVALID'
      : patch
        ? `PATCH_${patch.details.reason.toUpperCase()}`
        : cause instanceof HelperToolError || cause instanceof AppError
          ? cause.code
          : (/^[A-Z][A-Z_]+/u.exec(message)?.[0] ??
            (status === 409
              ? 'REVISION_CONFLICT'
              : status === 400
                ? 'INVALID_ARGUMENTS'
                : 'HELPER_TOOL_FAILED'));
  const stopped =
    status === 401 ||
    status === 403 ||
    /^(CURRENT_HELPER_TASK|HELPER_EFFECTS_ALREADY_COMMITTED|TASK_NOT_|MODEL_CALL_BUDGET)/u.test(
      code
    );
  const invalidArguments =
    !['DATA_RESULT_INVALID', 'DATA_INPUT_INVALID'].includes(code) &&
    /^(DATA_[A-Z_]+_(INVALID|REQUIRED)|DATA_UNKNOWN_ARGUMENT|DATA_EMPTY_PATTERN|DATA_USE_CHATS_SCOPE|SCENE_REGEX_INVALID_[A-Z_]+|SCENE_SEARCH_GUARDS_REQUIRED)$/u.test(
      code
    );
  const wrongProfileScope = code === 'ILLUSTRATION_PROFILE_CHAT_ONLY';
  const needsChat = code === 'CHAT_SCOPE_REQUIRED';
  const retryMode = needsChat
    ? 'correct_arguments'
    : stopped
      ? 'never'
      : wrongProfileScope
        ? 'switch_tool'
        : unknownSqlColumn || patch || invalidArguments
          ? 'correct_arguments'
          : status === 409 || status === 404
            ? 'refresh_then_retry'
            : status === 400
              ? 'correct_arguments'
              : status === 413 || code === 'DATA_QUERY_TIMEOUT'
                ? 'narrow_read'
                : readOnly
                  ? 'never'
                  : 'inspect_outcome';
  return {
    error: message,
    code,
    ...(cause instanceof AppError && cause.params !== undefined ? { params: cause.params } : {}),
    recoverable: !['never', 'inspect_outcome'].includes(retryMode),
    retryMode,
    outcome: retryMode === 'inspect_outcome' ? 'unknown' : 'unchanged',
    ...(patch || batch
      ? {
          details: {
            ...(batch ? { itemIndex: batch.itemIndex, kind: batch.kind, id: batch.id } : {}),
            ...patch?.details,
          },
        }
      : {}),
    nextAction: needsChat
      ? {
          tool: 'chat_manage',
          guidance:
            'Pass an explicit target chatId (discover via chat_manage action=list or db_query over agent_chats); chat-scoped operations require a chatId.',
        }
      : wrongProfileScope
        ? {
            tool: 'resource_read',
            guidance:
              'Shared bot/persona appearance defaults live on the library content resource: read its revision and source.appearanceProfilesPath via resource_read, then patch with resource_patch.',
          }
        : unknownSqlColumn
          ? 'Fix the SQL query using the columns listed in the error.'
          : retryMode === 'refresh_then_retry'
            ? 'Re-read the affected resource or task state to pick up the current revision before retrying.'
            : retryMode === 'correct_arguments'
              ? "Adjust the arguments to match the tool's input schema."
              : retryMode === 'narrow_read'
                ? 'Request fewer items or a smaller offset/limit range.'
                : retryMode === 'inspect_outcome'
                  ? 'Inspect the task and committed effects before deciding whether another write is needed.'
                  : 'Stop this operation and report the condition to the user.',
  };
}
