"""Usage: python fit-history.py /path/to/extracted/numeric/lab

Reads numeric .npz matrices only. Uses neither Git nor external training code.
Same listwise objective as the lab, projected to the inexpensive 11 features.
"""
import json
import pathlib
import sys
import numpy as np

projects = ['tooler', 'spark', 'rapids', 'molecule', 'lucide']
features = [12, 17, 18, 19, 27, 28, 33, 34, 35, 36, 37]


def load(project):
    rows = []
    with np.load(pathlib.Path(sys.argv[1]) / (project + '.npz'), allow_pickle=False) as data:
        x = data['x'][:, features].astype(float)
        y = data['y']
        for i, (start, end) in enumerate(zip(data['edges'], data['edges'][1:])):
            if data['mode'][i] == 'anchor':
                rows.append((x[start:end], y[start:end], data['targets'][i], data['train'][i]))
    return rows


def train(corpus):
    examples = []
    for group in corpus:
        usable = [(x, y/y.sum()) for x, y, _, earlier in group if earlier and y.sum()]
        examples.extend((x, y, 1 / (len(usable) * len(corpus))) for x, y in usable)
    x = np.vstack([v[0] for v in examples])
    y = np.hstack([v[1] for v in examples])
    sizes = [len(v[1]) for v in examples]
    starts = np.cumsum(sizes) - sizes
    idx = np.repeat(np.arange(len(sizes)), sizes)
    w = np.array([v[2] for v in examples])
    coef = np.zeros(x.shape[1])
    for _ in range(16):
        logits = x @ coef
        probs = np.exp(logits - np.maximum.reduceat(logits, starts)[idx])
        probs /= np.add.reduceat(probs, starts)[idx]
        gradient = x.T @ ((probs-y) * w[idx]) + .003 * coef
        if np.linalg.norm(gradient) < 1e-8:
            break
        xp = x * probs[:, None]
        means = np.add.reduceat(xp, starts, axis=0)
        h = x.T @ (xp*w[idx, None]) - means.T @ (means*w[:, None]) + .003 * np.eye(len(coef))
        step = np.linalg.solve(h, gradient)
        coef -= step / max(1, np.linalg.norm(step)/3)
    return coef


def evaluate(rows, coef):
    recall = [y[np.argsort(-(x@coef), kind='stable')[:5]].sum()/n for x, y, n, early in rows if not early]
    return np.mean(recall)


samples = {p: load(p) for p in projects}
results = {}
for p in projects:
    exclude = {'spark', 'rapids'} if p in ('spark', 'rapids') else {p}
    coef = train([rows for name, rows in samples.items() if name not in exclude])
    results[p] = evaluate(samples[p], coef)
print(json.dumps(dict(weights=train(list(samples.values())).round(7).tolist(), recall5=results,
                      macro=np.mean(list(results.values()))), indent=2))
