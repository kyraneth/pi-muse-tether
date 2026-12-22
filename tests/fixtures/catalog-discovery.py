#!/usr/bin/env python3
"""Offline MSP discovery fixture. Never delegates to an official client or model."""
import json, os, sys
with open(os.environ['CATALOG_ENTRY_CALLS'], 'a') as log:
    log.write(json.dumps({'argv': sys.argv[1:]}) + '\n')
if sys.argv[1:] == ['--version']:
    print('Muse Code 1.4.14 (1.4.14-R7309.1)')
    raise SystemExit(0)
if sys.argv[1:] == ['skills', 'list', '--json']:
    print('{"skills":[]}')
    raise SystemExit(0)
if sys.argv[1:] == ['login'] and os.environ.get('CATALOG_ENTRY_LOGIN') == '1':
    gate = os.environ.get('CATALOG_ENTRY_LOGIN_GATE')
    if gate:
        print('confirm this code matches:\nFIXTURE-LOGIN', flush=True)
        with open(gate) as release:
            outcome = release.read().strip()
        if outcome != 'success':
            raise SystemExit(1)
        os.replace(os.environ['CATALOG_ENTRY_LOGIN_NEXT'], os.environ['CATALOG_ENTRY_FIXTURE'])
    raise SystemExit(0)
if sys.argv[1:] == ['usage', '--json'] and os.environ.get('CATALOG_ENTRY_LOGIN') == '1':
    print('{"tier":"Synthetic plan"}')
    raise SystemExit(0)
if not sys.argv[1:] or sys.argv[1] != 'serve':
    raise SystemExit('Offline discovery fixture refuses non-serve command')
session = 'catalog-fixture-session'
selected = None
sequence = 0
serving = '--preset' not in sys.argv[1:]
for line in sys.stdin:
    request = json.loads(line)
    method = request.get('method')
    params = request.get('params', {})
    with open(os.environ['CATALOG_ENTRY_CALLS'], 'a') as log:
        log.write(json.dumps({'method': method, 'serving': serving, 'inSession': params.get('sessionId') == session}) + '\n')
    if method == 'initialized':
        continue
    if method == 'initialize':
        result = {'serverInfo': {'name': 'offline-catalog-fixture', 'version': '1.4.14'},
                  'sessionDurability': 'ephemeral', 'grantedCapabilities': ['sessionMcp'],
                  'schema': {'version': 1, 'fingerprint': 'sha256:c94c3d1f2f51e6424074b9ec43eac3eedcf532d3dcd77351ec1383a87d3049c6'}}
    elif method == 'model/list':
        path = os.environ.get('CATALOG_ENTRY_ADMISSION') if serving else None
        with open(path or os.environ['CATALOG_ENTRY_FIXTURE']) as fixture:
            result = json.load(fixture)
        if params.get('sessionId') == session and selected:
            for row in result.get('models', []):
                row['isActive'] = row.get('modelId') == selected
        if os.environ.get('CATALOG_ENTRY_REQUIRE_VENDOR_SEED') == '1' and not result.get('offlineFailure'):
            # Model the official client's bundled response when its saved provider
            # catalogue is not visible in the child data root.
            seed = os.path.join(os.environ['XDG_DATA_HOME'], 'muse/model-catalog/6d657461__p66697874757265.json')
            try:
                with open(seed) as cache:
                    seeded = json.load(cache) == result
            except FileNotFoundError:
                seeded = False
            if not seeded:
                result = {**result, 'source': 'bundledCatalog', 'models': []}
        if result.get('offlineFailure') or result.get('signedOut'):
            message = 'Not logged in' if result.get('signedOut') else 'synthetic discovery failure'
            print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'error': {'code': -32000, 'message': message,
                              'data': {'kind': 'fixtureRefusal', 'retryable': False}}}), flush=True)
            continue
    elif serving and method == 'session/start':
        selected = params.get('modelId')
        result = {'session': {'sessionId': session, 'modelId': selected, 'providerId': 'meta',
                              'permissionState': {'reviewerAuthority': 'human'}}, 'viewCursor': str(sequence)}
    elif serving and method == 'usage/read':
        result = {'usage': {}}
    elif serving and method == 'turn/start':
        turn = params['commandId']
        result = {'commandId': turn, 'status': 'accepted', 'disposition': 'started', 'startedNewTurn': True, 'turnId': turn}
        print(json.dumps({'jsonrpc':'2.0', 'id':request['id'], 'result':result}), flush=True)
        frames = [('turn/started', {'commandId': turn}),
                  ('item/completed', {'item': {'itemId': turn, 'kind': 'agentMessage', 'text': 'SYNTHETIC_LIFECYCLE_OK'}}),
                  ('session/tokenUsage', {'totalTokens': 5, 'usage': {'inputTokens': 3, 'outputTokens': 2, 'cacheReadTokens': 0, 'cacheWriteTokens': 0, 'reasoningTokens': 0}}),
                  ('turn/completed', {'terminal': 'completed'})]
        for name, payload in frames:
            sequence += 1
            cursor = {'id': str(sequence), 'sequence': sequence}
            print(json.dumps({'jsonrpc': '2.0', 'method': name, 'params': dict(payload, modelId=selected,
                   sessionId=session, turnId=turn, viewCursor=str(sequence), sourceRange={'first':cursor,'last':cursor,
                   'stream': {'id':session,'kind':'session'}})}), flush=True)
        continue
    else:
        raise SystemExit('Offline discovery fixture refuses ' + str(method))
    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}), flush=True)
