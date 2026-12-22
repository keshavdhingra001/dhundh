#!/usr/bin/env python3
"""Structural checks for infra/ that need no AWS account: python3 infra/check.py

- template.yaml parses (CloudFormation short-form tags understood) and has the expected resources/outputs
- every function: nodejs22.x + arm64 (via Globals), esbuild entry point exists and exports the handler
- IAM: no wildcard actions; '*' resources only where the service has no resource-level scoping
- confirm.asl.json is valid JSON, every Next/Default/Choice target exists, every state is reachable,
  no dead ends, and every ${Var} it uses is supplied by DefinitionSubstitutions
"""
import json
import os
import re
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
errors = []


def err(msg):
    errors.append(msg)


class CfnLoader(yaml.SafeLoader):
    pass


def _tag(loader, suffix, node):
    if isinstance(node, yaml.ScalarNode):
        v = loader.construct_scalar(node)
    elif isinstance(node, yaml.SequenceNode):
        v = loader.construct_sequence(node, deep=True)
    else:
        v = loader.construct_mapping(node, deep=True)
    return {('Ref' if suffix == 'Ref' else 'Fn::' + suffix): v}


CfnLoader.add_multi_constructor('!', _tag)

with open(os.path.join(HERE, 'template.yaml')) as f:
    tpl = yaml.load(f, Loader=CfnLoader)

res = tpl['Resources']
glob = tpl.get('Globals', {}).get('Function', {})
if glob.get('Runtime') != 'nodejs22.x':
    err('Globals.Function.Runtime must be nodejs22.x')
if glob.get('Architectures') != ['arm64']:
    err('Globals.Function.Architectures must be [arm64]')

need = {
    'AWS::DynamoDB::Table', 'AWS::Serverless::HttpApi', 'AWS::Serverless::StateMachine', 'AWS::Location::APIKey',
    'AWS::S3::Bucket', 'AWS::CloudFront::Distribution', 'AWS::CloudFront::OriginAccessControl',
}
have = {r['Type'] for r in res.values()}
for t in need - have:
    err(f'missing resource type {t}')

table = next(r for r in res.values() if r['Type'] == 'AWS::DynamoDB::Table')['Properties']
if not table.get('TimeToLiveSpecification', {}).get('Enabled'):
    err('table TTL not enabled')
if table.get('BillingMode') != 'PAY_PER_REQUEST':
    err('table must be on-demand')
if 'StreamSpecification' not in table:
    err('table stream missing')

for name, r in res.items():
    if r['Type'] != 'AWS::Serverless::Function':
        continue
    props = r['Properties']
    meta = r.get('Metadata', {})
    if meta.get('BuildMethod') != 'esbuild':
        err(f'{name}: BuildMethod must be esbuild')
    entries = meta.get('BuildProperties', {}).get('EntryPoints', [])
    if len(entries) != 1:
        err(f'{name}: exactly one EntryPoint expected')
        continue
    src = os.path.normpath(os.path.join(HERE, props['CodeUri'], entries[0]))
    if not os.path.exists(src):
        err(f'{name}: entry point {src} missing')
        continue
    mod, export = props['Handler'].split('.')
    if mod != os.path.splitext(os.path.basename(src))[0]:
        err(f'{name}: handler module {mod} does not match entry {entries[0]}')
    code = open(src).read()
    if not re.search(rf'export\s+(const|async function|function)\s+{export}\b', code):
        err(f'{name}: {entries[0]} does not export {export}')
    for pol in props.get('Policies', []):
        for st in pol.get('Statement', []) if isinstance(pol, dict) else []:
            acts = st['Action'] if isinstance(st['Action'], list) else [st['Action']]
            for a in acts:
                if a == '*' or a.endswith(':*'):
                    err(f'{name}: wildcard action {a}')
            if st.get('Resource') == '*' and acts != ['polly:SynthesizeSpeech']:
                err(f'{name}: Resource * for {acts}')

for out in ['ApiUrl', 'WebUrl', 'MapStyleUrl']:
    if out not in tpl.get('Outputs', {}):
        err(f'missing output {out}')

# ---- state machine
sm = next(r for r in res.values() if r['Type'] == 'AWS::Serverless::StateMachine')['Properties']
asl_path = os.path.join(HERE, sm['DefinitionUri'])
try:
    asl = json.load(open(asl_path))
except json.JSONDecodeError as e:
    err(f'confirm.asl.json invalid JSON: {e}')
    asl = None

if asl:
    states = asl['States']
    if asl['StartAt'] not in states:
        err('StartAt target missing')
    edges = {}
    for n, s in states.items():
        targets = []
        if 'Next' in s:
            targets.append(s['Next'])
        if s['Type'] == 'Choice':
            targets += [c['Next'] for c in s['Choices']]
            if 'Default' in s:
                targets.append(s['Default'])
        for c in s.get('Catch', []):
            targets.append(c['Next'])
        for t in targets:
            if t not in states:
                err(f'state {n} -> unknown {t}')
        if s['Type'] not in ('Succeed', 'Fail') and not targets and not s.get('End'):
            err(f'state {n} is a dead end')
        edges[n] = targets
    seen, todo = set(), [asl['StartAt']]
    while todo:
        n = todo.pop()
        if n in seen:
            continue
        seen.add(n)
        todo += edges.get(n, [])
    for n in set(states) - seen:
        err(f'state {n} unreachable')
    used = set(re.findall(r'\$\{(\w+)\}', open(asl_path).read()))
    supplied = set(sm.get('DefinitionSubstitutions', {}))
    for v in used - supplied:
        err(f'ASL uses ${{{v}}} but DefinitionSubstitutions does not supply it')
    waits = [s['Seconds'] for s in states.values() if s['Type'] == 'Wait']
    if sorted(waits) != [60, 600]:
        err(f'expected Wait 60 s and 600 s, got {waits}')

if errors:
    print('\n'.join('FAIL ' + e for e in errors))
    sys.exit(1)
print(f'ok: {len(res)} resources, {len(asl["States"]) if asl else 0} states, IAM and ASL wiring consistent')
