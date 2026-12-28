#!/usr/bin/env node
// PreToolUse hook for the PowerShell tool.
//
// The gws skills are written for a POSIX shell, and Windows PowerShell 5.1
// strips the inner quotes from JSON arguments: --params '{"pageSize": 5}'
// reaches gws as {pageSize: 5} and fails. Blocking gws here (exit code 2)
// makes Claude re-run the command with the Bash tool (Git Bash) instead.
//
// Only running gws is blocked. A command that mentions gws in a comment or in
// quotes, such as a search for 'node|gws', goes through.

// A command is at the start of a line or after ; | & ( { =
const START = String.raw`(?:^|[;|&({=])\s*(?:[&.]\s*)?`;
const GWS = String.raw`(?:[^\s"';|&(){}=]*[\\/])?gws(?:\.(?:cmd|ps1|exe))?`;
const GWS_COMMAND = new RegExp(String.raw`${START}${GWS}(?=\s|$|[;|)}&])`, 'im');
// Another shell or launcher that is handed gws: cmd /c gws, powershell -Command gws, Start-Process gws
const LAUNCHER = String.raw`(?:cmd(?:\.exe)?(?:\s+/\w+)*\s+/[ck]|(?:powershell|pwsh)(?:\.exe)?(?:\s+-\w+)*\s+-c(?:ommand)?|(?:start-process|start|saps)(?:\s+-(?:filepath|nonewwindow|wait))*)`;
const LAUNCHED_GWS = new RegExp(String.raw`${START}${LAUNCHER}\s+(?:[&.]\s*)?${GWS}(?=\s|$|[;|)}&])`, 'im');

const COMMENT_OR_STRING = /<#[\s\S]*?#>|@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[\s\S]*?\r?\n"@|'(?:[^']|'')*'|"(?:[^"`]|`[\s\S]|"")*"|(?<=^|\s)#[^\r\n]*/g;
const RUNS_NEXT = new RegExp(String.raw`(?:(?:^|[;|&({=\s])[&.]|${START}${LAUNCHER})\s*$`, 'i');

// Blanks out comments and quoted text, except a quoted program that is run, as
// in & "C:\npm\gws.cmd" or cmd /c "gws ...". Its quotes go, and so do the
// spaces in its folders, so it reads like an unquoted one.
function commandsOnly(script) {
  let out = '';
  let end = 0;
  for (const match of script.matchAll(COMMENT_OR_STRING)) {
    out += script.slice(end, match.index);
    end = match.index + match[0].length;
    const quoted = /^['"]/.test(match[0]);
    if (quoted && RUNS_NEXT.test(out)) out += match[0].slice(1, -1).replace(/[^\\/"]*[\\/]/g, (folder) => folder.replace(/\s/g, '_'));
    else out += quoted ? '""' : ' ';
  }
  return out + script.slice(end);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  let command = '';
  try {
    command = commandsOnly(String(JSON.parse(input).tool_input?.command ?? ''));
  } catch {
    process.exit(0); // unreadable input: never block
  }

  if (GWS_COMMAND.test(command) || LAUNCHED_GWS.test(command)) {
    process.stderr.write(
      'Blocked by the work-from-everywhere plugin: run gws with the Bash tool (Git Bash), not PowerShell. ' +
        'The gws skills use POSIX shell syntax, and Windows PowerShell 5.1 strips the inner quotes from ' +
        `JSON arguments like --params '{"pageSize": 5}'. Re-run the same command with the Bash tool.`
    );
    process.exit(2);
  }
  process.exit(0);
});
