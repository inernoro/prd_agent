#!/usr/bin/env python3
"""独立 CDS 探测与状态快照。配置只从权限 0600 的文件读取，日志不输出凭据。"""
import argparse
import concurrent.futures
import importlib.util
import datetime as dt
import json
import math
import os
from pathlib import Path
import time
import urllib.request
import urllib.parse
import uuid


CATALOG = json.loads((Path(__file__).resolve().parents[1] / 'src/shared/notification-templates.json').read_text(encoding='utf-8'))

def iso(now):
    return dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat()


def read_url(url, headers=None, limit=2_000_000):
    request = urllib.request.Request(url, headers={'User-Agent': 'cds-independent-monitor', **(headers or {})})
    with urllib.request.urlopen(request, timeout=15) as response:
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ValueError('response too large')
        return body


def sample_expired(target, now):
    def duration(key):
        value = target.get(key)
        return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0 else 0
    # 保留原十一分钟下限，低频检查则按自身周期、超时与一分钟宽限判断。
    allowed = max(660, duration('intervalSeconds') + duration('timeoutMs') / 1000 + 60)
    return now * 1000 - (target.get('lastSample') or {}).get('t', 0) > allowed * 1000


def inspect(config, now):
    root_ok = False
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
    root_request = pool.submit(read_url, config['cdsBase'] + '/status')
    summary_request = pool.submit(read_url, config['cdsBase'] + '/api/uptime/summary?segments=12', config['headers'])
    pool.shutdown(wait=False)
    try:
        html = root_request.result().decode('utf-8')
        root_ok = '<html' in html.lower() and '<script' in html.lower()
    except Exception:
        pass
    try:
        summary = json.loads(summary_request.result())
        generated = float(summary['generatedAt']) / 1000
        targets = [t for t in summary['targets'] if t.get('projectId') == 'cds-self-monitor'
                   and t.get('enabled') is not False and t.get('status') != 'paused']
        fresh = -60 <= now - generated <= 180
        unknown = [t for t in targets if (t.get('lastSample') or {}).get('noData') or sample_expired(t, now)]
        collection_down = any(t['id'].startswith('monitor@self-collection-') and t['status'] == 'down' for t in targets)
        # 公开快照只发布结论；内部指标值、地址、异常和其他项目一律不外发。
        metrics = [{'id': t['id'], 'name': t['name'], 'startedAt': iso(t['openIncidentSince']/1000) if t.get('openIncidentSince') else None, 'state': 'unknown' if t in unknown else t['status'], 'lastKnownState': t['status']}
                   for t in targets if not t['id'].startswith('monitor@self-collection-')]
        data_ok = fresh and bool(targets) and not collection_down and not any(t.get('observeMode') != 'passive' or t.get('sampleCount') != 0 for t in unknown)
        return {'reachable': root_ok, 'dataOk': data_ok, 'metrics': metrics, 'observedAt': iso(now),
                'summaryAt': iso(generated),
                # 能取得新鲜汇总时，真实指标/采集告警由 CDS 负责，外部不重复发送。
                'notifyEligible': not root_ok or not fresh or any(sample_expired(t, now) for t in targets),
                'reason': 'unreachable' if not root_ok else 'collection' if not data_ok else None}
    except Exception:
        return {'reachable': root_ok, 'dataOk': False, 'metrics': [], 'observedAt': iso(now),
                'notifyEligible': True, 'reason': 'collection' if root_ok else 'unreachable'}


def advance(state, observation, now):
    previous = state.get('checkedAt', 0)
    if now - previous > 150:
        state['failures'] = 0
        state['healthySince'] = None
    state['checkedAt'] = now
    if not observation.get('metrics') and state.get('observation', {}).get('metrics'):
        observation['metrics'] = [{**metric, 'state': 'unknown'} for metric in state['observation']['metrics']]
    state['observation'] = observation
    event = state.get('incident')
    transition = None
    if observation['reason']:
        state['healthySince'] = None
        state['failures'] = state.get('failures', 0) + 1
        if not event and state['failures'] >= observation.get('failureThreshold', 3):
            event = {'id': str(uuid.uuid4()), 'startedAt': iso(now), 'state': 'open', 'reason': observation['reason']}
            state['incident'] = event
            transition = 'down'
        elif event:
            if event['reason'] != 'unreachable' and observation['reason'] == 'unreachable' and not event.get('escalated'):
                event['escalated'] = True
                transition = 'escalated'
            event['reason'] = observation['reason']
        if event:
            event['updatedAt'] = iso(now)
    else:
        state['failures'] = 0
        if state.get('healthySince') is None:
            state['healthySince'] = now
        if event and now - state['healthySince'] >= 600:
            event.update(state='resolved', endedAt=iso(now), updatedAt=iso(now))
            state['history'] = [event, *state.get('history', [])][:50]
            state['incident'] = None
            transition = 'recovered'
    return transition


def public_snapshot(state, config, now):
    obs = state.get('observation', {})
    def event_view(event):
        return {k: event[k] for k in ['id', 'startedAt', 'updatedAt', 'endedAt', 'state', 'reason'] if k in event} if event else None
    def display(value):
        return {k: str(value[k])[:64] for k in ['name', 'environment'] if value.get(k)}
    public = config.get('publicIdentity', {})
    return {'updatedAt': iso(now), 'staleAfterSeconds': 180, 'incident': event_view(state.get('incident')),
            'history': [event_view(e) for e in state.get('history', [])],
            'reachable': obs.get('reachable'), 'dataOk': obs.get('dataOk'),
            'metrics': [], 'summaryAt': obs.get('summaryAt'),
            'identity': {'observer': display(public.get('observer', {})), 'subject': display(public.get('subject', {}))},
            'checking': bool(state.get('failures')) and not state.get('incident'),
            'notificationReady': bool(config.get('bark', {}).get('key')), 'timeoutSeconds': 15, 'checkIntervalSeconds': config.get('intervalSeconds', 60), 'consoleUrl': config.get('publicConsoleUrl', '')}


def identity_label(value):
    return ' · '.join(str(value[k]) for k in ['name', 'environment', 'location'] if value.get(k)) or '身份尚未配置'


def observe_restart(config, relay_state, now, dispatcher):
    marker = relay_state.get('processStartedAt')
    previous = relay_state.get('observedProcessStartedAt')
    subject = config.get('identity', {}).get('subject', {})
    declared = subject.get('environment')
    production = declared in ('production', CATALOG['environments']['production']) or CATALOG['environmentAliases'].get(declared) == 'production'
    if not relay_state.get('enabled') or not subject.get('id') or not production:
        return
    try:
        started = dt.datetime.fromisoformat(marker.replace('Z', '+00:00'))
        if started.tzinfo is None or started.timestamp() > now + 60:
            return
        if previous and started <= dt.datetime.fromisoformat(previous.replace('Z', '+00:00')):
            return
    except (AttributeError, ValueError, TypeError, OverflowError):
        return
    if previous:
        title = CATALOG['environments']['production'] + ' ' + CATALOG['systems']['cds']
        message = {'title': title, 'body': CATALOG['templates']['REL-08']['text'],
                   'notificationOrigin': {'environment': 'production', 'system': 'cds'},
                   'url': config['publicUrl'], 'group': title, 'level': 'active', 'routineChange': True}
        for channel in relay_state.get('channels', []):
            projects = channel.get('projects', [])
            if (channel.get('enabled') and 'production-change' in channel.get('events', [])
                    and (not projects or 'cds-self-monitor' in projects)):
                dispatcher.submit(channel, message, 'restart:' + subject['id'] + ':' + marker, now)
    relay_state['observedProcessStartedAt'] = marker


def incident_url(config, event_id):
    url = urllib.parse.urlsplit(config['publicUrl'])
    query = urllib.parse.parse_qs(url.query)
    query['incident'] = [event_id]
    return urllib.parse.urlunsplit(url._replace(query=urllib.parse.urlencode(query, doseq=True)))


def notify(config, state, transition, now, dispatcher=None, snapshot_available=True):
    bark = config.get('bark')
    if not bark or not bark.get('key') or not transition:
        return
    event = state.get('incident') or state.get('history', [{}])[0]
    if transition == 'recovered' and not any(d.get('accepted') and d.get('incidentId') == event.get('id') and d.get('transition') != 'recovered' for d in state.get('deliveries', [])):
        return True
    identity = config.get('identity', {})
    declared = identity.get('subject', {}).get('environment')
    environment = declared if declared in CATALOG['environments'] else next((key for key, label in CATALOG['environments'].items() if label == declared), CATALOG.get('environmentAliases', {}).get(declared, 'unknown'))
    template_id = 'MON-03' if transition == 'recovered' else 'MON-01' if event.get('reason') == 'unreachable' else 'MON-02'
    function = '入口' if event.get('reason') == 'unreachable' else '监控读取'
    title = CATALOG['environments'][environment] + ' ' + CATALOG['systems']['cds']
    body = CATALOG['templates'][template_id]['text'].replace('{function}', function).replace('{subject}', CATALOG['systems']['cds'])
    payload = {'device_key': bark['key'], 'title': title, 'body': body,
               'notificationOrigin': {'environment': environment, 'system': 'cds'},
               'url': incident_url(config, event.get('id', '')) if snapshot_available else config['publicUrl'],
               'group': title, 'level': 'passive' if transition == 'recovered' else 'active'}
    icon = identity.get('observer', {}).get('iconUrl') or bark.get('iconUrl')
    if icon:
        parsed = urllib.parse.urlsplit(icon)
        if parsed.scheme == 'https' and not parsed.username and not parsed.password and not parsed.query and not parsed.fragment:
            payload['icon'] = icon
    if dispatcher is not None:
        message = {k: v for k, v in payload.items() if k != 'device_key'}
        urgent_key = ('platform:' + identity.get('subject', {}).get('id', 'primary') + ':' + event.get('reason', 'unknown')) if transition != 'recovered' else None
        accepted = dispatcher.submit({'bark': bark}, message, 'platform:' + event['id'] + ':' + transition, now, urgent_key=urgent_key)
        if accepted is None:
            return 'queued'
        state['deliveries'] = [{'at': iso(now), 'incidentId': event['id'], 'transition': transition, 'accepted': accepted}, *state.get('deliveries', [])][:200]
        return accepted
    ok = None
    try:
        request = urllib.request.Request(bark.get('serverUrl', 'https://api.day.app').rstrip('/') + '/push',
                                         data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=15) as response:
            result = json.loads(response.read(4096))
            ok = response.status == 200 and result.get('code') == 200
    except Exception:
        pass
    state['deliveries'] = [{'at': iso(now), 'incidentId': event.get('id'), 'transition': transition, 'accepted': ok}, *state.get('deliveries', [])][:200]
    return ok


def publish(config, snapshot):
    # 运行快照只进对象存储，禁止退回 Git 提交。存储凭据只从私有配置读取。
    from qcloud_cos import CosConfig, CosS3Client
    storage = config['storage']
    client = CosS3Client(CosConfig(Region=storage['region'], SecretId=storage['secretId'],
                                 SecretKey=storage['secretKey'], Scheme='https', Timeout=8))
    client.put_object(Bucket=storage['bucket'], Key=storage['objectKey'],
                      Body=json.dumps(snapshot, ensure_ascii=False).encode(),
                      ACL='public-read', ContentType='application/json; charset=utf-8', CacheControl='no-store')


def tick(config, state, now, dispatcher=None, persist=lambda: None):
    observation = inspect(config, now)
    observation['failureThreshold'] = config.get('failureThreshold', 3)
    transition = advance(state, observation, now)
    event = state.get('incident')
    eligible = observation.get('notifyEligible', True)
    if transition == 'recovered':
        state['pending'] = {'transition': transition, 'attempts': 0, 'nextAt': now}
    elif event and eligible and (state.get('notificationIncidentId') != event['id'] or transition == 'escalated'):
        state['notificationIncidentId'] = event['id']
        state['pending'] = {'transition': 'escalated' if transition == 'escalated' else 'down', 'attempts': 0, 'nextAt': now}
    persist()
    # 独立通知出口不能被状态页的对象存储拖停。快照不可用时通知回到状态页入口。
    snapshot_available = True
    try:
        publish(config, public_snapshot(state, config, now))
    except Exception:
        if dispatcher is None:
            raise
        snapshot_available = False
        print(json.dumps({'at': iso(now), 'result': 'snapshot-publish-unavailable'}), flush=True)
    pending = state.get('pending')
    if pending and (eligible or pending['transition'] == 'recovered') and config.get('bark') and now >= pending['nextAt']:
        accepted = notify(config, state, pending['transition'], now, dispatcher, snapshot_available)
        if accepted == 'queued':
            return
        pending['attempts'] += 1
        pending['nextAt'] = now + 300
        if accepted or accepted is None or pending['attempts'] >= 3:
            state.pop('pending', None)


def flush_phone(dispatcher, literary):
    now = time.time()
    if literary:
        literary.dispatch(dispatcher, now)
    dispatcher.flush(now, literary.can_send if literary else None)
    if literary:
        # 受理结果回写后才接受值班反馈。超时与拒绝都不得盲目重发给同一人。
        literary.dispatch(dispatcher, time.time())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    config_path = Path(args.config)
    if config_path.stat().st_mode & 0o077:
        raise SystemExit('配置文件必须仅服务账号可读（0600）')
    import fcntl
    lock = config_path.with_name('monitor.lock').open('w')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    config = json.loads(config_path.read_text(encoding='utf-8'))
    path = config_path.with_name('state.json')
    state = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    spec = importlib.util.spec_from_file_location('alarm_relay', Path(__file__).with_name('independent-alarm-relay.py'))
    relay = importlib.util.module_from_spec(spec); spec.loader.exec_module(relay)
    guard_spec = importlib.util.spec_from_file_location('phone_dispatch', Path(__file__).with_name('phone-dispatch.py'))
    guard_module = importlib.util.module_from_spec(guard_spec); guard_spec.loader.exec_module(guard_module)
    dispatch_path = config_path.with_name('phone-dispatch-state.json')
    dispatch_state = json.loads(dispatch_path.read_text(encoding='utf-8')) if dispatch_path.exists() else {}
    dispatcher = guard_module.PhoneDispatch(dispatch_state, lambda: relay.save(dispatch_path, dispatch_state), relay.send)
    perception = None
    if 'perception' in config:
        perception_config = config['perception']
        inbox_spec = importlib.util.spec_from_file_location('perception_inbox', Path(__file__).with_name('perception-inbox.py'))
        inbox_module = importlib.util.module_from_spec(inbox_spec)
        inbox_spec.loader.exec_module(inbox_module)
        perception = inbox_module.PerceptionInbox(config_path.with_name('perception-events.sqlite3'), perception_config)
        listener = perception.listen(perception_config['port'])
        print(json.dumps({'result': 'perception-intake-ready', 'port': listener.server_port}), flush=True)
    relay_path = config_path.with_name('relay-state.json')
    relay_state = json.loads(relay_path.read_text(encoding='utf-8')) if relay_path.exists() else {}
    cached_channels = relay_state.get('channels', [])
    if cached_channels and relay_state.get('enabled'):
        config['bark'] = cached_channels[0].get('bark', {})
        config['publicUrl'] = cached_channels[0].get('incidentPageUrl') or config['publicUrl']
    last_inspect = 0
    literary = perception and perception.literary
    while True:
        started = time.time()
        try:
            if perception:
                perception.dispatch(dispatcher, started)
            if config.get('relayPrivateKey'):
                try:
                    relay.poll(config, relay_state, started)
                    observe_restart(config, relay_state, started, dispatcher)
                    relay.save(relay_path, relay_state)
                    # 外部监控保留既有通道的安全副本，主站不可达时也能发送平台事故。
                    channels = relay_state.get('channels', [])
                    if channels and relay_state.get('enabled'):
                        config['bark'] = channels[0].get('bark', {})
                        config['publicUrl'] = channels[0].get('incidentPageUrl') or config['publicUrl']
                    else:
                        config.pop('bark', None)
                except Exception:
                    print(json.dumps({'at': iso(started), 'result': 'relay-sync-unavailable'}), flush=True)
                relay.process(relay_state, started, lambda: relay.save(relay_path, relay_state),
                    dispatcher=dispatcher, platform_incident=state.get('incident') if any(d.get('accepted') and d.get('incidentId') == (state.get('incident') or {}).get('id') for d in state.get('deliveries', [])) else None)
            if config.get('cdsBase') and started - last_inspect >= config.get('intervalSeconds', 60):
                tick(config, state, started, dispatcher, lambda: relay.save(path, state))
                last_inspect = started
            flush_phone(dispatcher, literary)
            print(json.dumps({'at': iso(started), 'result': 'published', 'incident': bool(state.get('incident'))}), flush=True)
        except Exception as error:
            print(json.dumps({'at': iso(started), 'result': 'failed', 'errorType': type(error).__name__}), flush=True)
        finally:
            tmp = path.with_suffix('.tmp')
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, 'w') as stream:
                json.dump(state, stream)
            os.replace(tmp, path)
        if args.once:
            break
        # 无新探针样本也要推进实收和接手期限。CDS 轮询仍维持原来的十秒周期。
        if literary:
            while time.time() - started < 9:
                time.sleep(1)
                try:
                    flush_phone(dispatcher, literary)
                except Exception as error:
                    print(json.dumps({'at': iso(time.time()), 'result': 'failed', 'errorType': type(error).__name__}), flush=True)
        time.sleep(max(1, 10 - (time.time() - started)))


if __name__ == '__main__':
    main()
