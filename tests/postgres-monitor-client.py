"""Keep one external TLS backend alive while the monitor reviews its commands."""

import ctypes as c
import os
import sys
from pathlib import Path


def main(bin_dir):
    with os.add_dll_directory(bin_dir):
        lib = c.CDLL(str(bin_dir / 'libpq.dll'))

    def bind(name, result_type, *argument_types):
        function = getattr(lib, name)
        function.argtypes = argument_types
        function.restype = result_type
        return function

    connect = bind('PQconnectdb', c.c_void_p, c.c_char_p)
    status = bind('PQstatus', c.c_int, c.c_void_p)
    backend = bind('PQbackendPID', c.c_int, c.c_void_p)
    execute = bind('PQexec', c.c_void_p, c.c_void_p, c.c_char_p)
    result_status = bind('PQresultStatus', c.c_int, c.c_void_p)
    sqlstate = bind('PQresultErrorField', c.c_char_p, c.c_void_p, c.c_int)
    value = bind('PQgetvalue', c.c_char_p, c.c_void_p, c.c_int, c.c_int)
    clear = bind('PQclear', None, c.c_void_p)
    finish = bind('PQfinish', None, c.c_void_p)
    tls = bind('PQsslInUse', c.c_int, c.c_void_p)
    connection = connect(b'')
    if not connection:
        raise RuntimeError('Could not allocate the external PostgreSQL client')

    def query(sql):
        result = execute(connection, sql)
        try:
            if not result:
                raise RuntimeError('The external PostgreSQL backend disconnected')
            code = result_status(result)
            if code == 1:  # PGRES_COMMAND_OK
                return None
            if code == 2:  # PGRES_TUPLES_OK
                return value(result, 0, 0)
            if sqlstate(result, ord('C')) == b'57014':
                return b'cancelled'
            raise RuntimeError('Unexpected external query failure')
        finally:
            if result:
                clear(result)

    try:
        assert status(connection) == 0 and tls(connection) == 1
        pid = backend(connection)
        print(pid, flush=True)
        for line in sys.stdin:
            action = line.strip()
            if action in ('short', 'long'):
                # Keep exactly the same SQL text and PID for two successive queries.
                query(b"SET fixture.delay = '2'" if action == 'short' else b"SET fixture.delay = '40'")
                result = query(b"SELECT pg_sleep(current_setting('fixture.delay')::float8) AS private_monitor_sql")
                assert result == (b'' if action == 'short' else b'cancelled')
                assert query(b'SELECT pg_backend_pid()') == str(pid).encode()
                print('completed' if action == 'short' else 'cancelled', flush=True)
            elif action == 'transaction':
                query(b'BEGIN')
                query(b'INSERT INTO report.write_probe VALUES (71491)')
                assert query(b'SELECT count(*) FROM report.write_probe WHERE id=71491') == b'1'
                print('transaction', flush=True)
            elif action == 'disconnected':
                result = execute(connection, b'SELECT 1')
                try:
                    assert status(connection) != 0
                    if result:
                        assert result_status(result) == 7  # PGRES_FATAL_ERROR
                finally:
                    if result:
                        clear(result)
                print('disconnected', flush=True)
                break
            else:
                raise ValueError('Unexpected fixture action')
    finally:
        finish(connection)


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())
