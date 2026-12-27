"""Run only against mongo-smoke.cjs's freshly initialized loopback server."""
import sys

from pymongo import MongoClient
from pymongo.errors import OperationFailure


port, ca_path, action = sys.argv[1:]
accounts = {
    'seed': ('stackport_fixture_admin', 'stackport-fixture-admin'),
    'monitor_query': ('monitor_reader', 'stackport-mongo-monitor-test'),
    'monitor_other': ('catalog_reader', 'stackport-mongo-catalog-test'),
    'monitor_finished': ('catalog_reader', 'stackport-mongo-catalog-test'),
}
user, password = accounts[action]
with MongoClient('localhost', port=int(port), tls=True, tlsCAFile=ca_path, directConnection=True,
                 serverSelectionTimeoutMS=3000, username=user, password=password, authSource='admin',
                 appname='monitor-hidden-client') as client:
    db = client.visible
    if action == 'seed':
        db.command('createRole', 'profiler_reader', privileges=[
            {'resource': {'db': 'visible', 'collection': 'system.profile'}, 'actions': ['find']}
        ], roles=[])
        client.admin.command('createUser', 'monitor_reader', pwd=accounts['monitor_query'][1],
                             roles=['clusterMonitor', {'role': 'read', 'db': 'visible'},
                                    {'role': 'profiler_reader', 'db': 'visible'}])
        for name in ('monitor_query', 'monitor_other'):
            db[name].insert_many({'_id': n} for n in range(300))
        db.monitor_finished.insert_many({'_id': n} for n in range(20))
        assert db.command('profile', -1)['was'] == 0
        db.command('profile', 2)
        try:
            for i in range(60):
                assert db.monitor_query.find_one({'_id': i}, comment='monitor-hidden-comment')
        finally:
            db.command('profile', 0)
        assert db['system.profile'].count_documents({'command.comment': 'monitor-hidden-comment'}) == 60
    else:
        # Separate clients for cancellation and for a target that naturally ends before approval.
        try:
            db[action].find_one({'$where': 'function () { sleep(150); return false; }'},
                                max_time_ms=45_000, comment='monitor-hidden-comment')
        except OperationFailure as error:
            if action == 'monitor_finished' or error.code != 11601:  # Interrupted
                raise
            print('interrupted')
        else:
            if action == 'monitor_finished':
                print('completed')
                sys.exit(0)
            raise AssertionError('The long-running read completed without interruption')
