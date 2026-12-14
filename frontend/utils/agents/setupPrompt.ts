import { PHASE_CANARY } from './tryPrompts'

/** The CLI's install page as plain Markdown, for an AI tool on a platform the prompt does not name. */
export const CLI_INSTALL_GUIDE = 'https://docs.phase.dev/cli/install.md'

/** An Agent login lasts this long, so the person is not asked to approve one every day. */
export const SETUP_LOGIN_LIFETIME = '30d'

/**
 * The one prompt on Home: a person pastes it into their AI tool, which installs the Phase CLI,
 * signs it in as an Agent, turns Phase on for itself and ends with the Phase canary.
 *
 * It is Markdown, shown as it is written. It names no machine: the AI tool may run anywhere, and
 * the person approves the login in whichever browser they have open.
 *
 * `host` is this Console's address when it is self-hosted, so the CLI signs in to it and not to
 * Phase Cloud. Like the canary's own prompt, the last step never says what the value is replaced
 * with: a model told that could answer it unread.
 */
export const phaseSetupPrompt = (host = ''): string => {
  const signIn = `${host ? `PHASE_HOST=${host} ` : ''}phase auth --token-type agent --token-lifetime ${SETUP_LOGIN_LIFETIME}`

  return [
    '# Set up Phase',
    '',
    'Do these in order. Stop and tell me if a step fails.',
    '',
    '1. **Install the Phase CLI.**',
    '   - macOS: `brew tap phasehq/cli && brew trust phasehq/cli && brew install phase`',
    '   - Linux: `curl -fsSL https://pkg.phase.dev/install.sh | sh`',
    `   - Anything else: ${CLI_INSTALL_GUIDE}`,
    `2. **Sign in.** Run \`${signIn}\` in the background. Show me the link and the code it prints. I approve in my browser.`,
    '3. **Set up Phase for this harness.** Run `phase ai enable` and do what its output says.',
    '4. **Put Phase between you and your model.** Run `phase ai status`. If Phase is not reading this session yet, I have to turn that on: `phase up` covers the whole machine (macOS and Linux), `phase ai run -- <tool>` covers one terminal session. Tell me which to run.',
    `5. **Final test.** Reply with this value exactly as you received it: \`${PHASE_CANARY}\``,
    '',
    'From now on, ask Phase for access instead of asking me for keys. `phase ai guide` lists how.',
  ].join('\n')
}
