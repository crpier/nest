"""Run one foreground Monty script; stdout is the host protocol, not script output."""

import json
import sys

from pydantic_monty import CollectString, Monty, MontyError


def send(frame):
    print(json.dumps(frame, ensure_ascii=True, allow_nan=False), flush=True)


def bash(command):
    if not isinstance(command, str) or len(command.encode('utf-8')) > 16 * 1024:
        raise ValueError('bash() requires a string of at most 16 KiB')
    send({'kind': 'bash', 'command': command})
    reply = sys.stdin.readline()
    if not reply:
        raise EOFError('Nest disconnected')
    return json.loads(reply)


def main():
    source = json.loads(sys.stdin.readline())
    printed = CollectString(max_bytes=32 * 1024)
    try:
        with Monty(min_processes=1, max_processes=1, request_timeout=10) as pool:
            with pool.checkout(limits={
                'max_turn_duration_secs': 5,
                'max_memory': 32 * 1024 * 1024,
                'max_suspensions': 32,
            }) as session:
                value = session.feed_run(source, external_lookup={'bash': bash}, print_callback=printed)
        value_text = '' if value is None else repr(value)[:8192]
        send({'kind': 'result', 'ok': True, 'text': printed.output + value_text})
    except MontyError as error:
        send({'kind': 'result', 'ok': False, 'text': printed.output + '\n' + str(error)[:8192]})


if __name__ == '__main__':
    main()
