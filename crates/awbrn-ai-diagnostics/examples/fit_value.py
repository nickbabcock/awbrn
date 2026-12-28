# /// script
# requires-python = ">=3.13"
# dependencies = ["numpy==2.3.4", "torch==2.9.1"]
# ///
"""Fit the position value of `awbrn_ai::position_value`.

Usage: fit_value.py <out.bin> <out.rows> <.pos files of the example selfplay>...

The first fit has the result of the game or the playout as its target, and
values each position with networks that did not see its map. In the second
fit, which is the model, the target of a position between two turns of a game
is a mix of the values of the later positions and the result (TD(lambda)),
which has less noise. Prints the held-out error of both. That of the second is
a little low: its targets come from networks that saw the held-out maps.
"""

import sys
from multiprocessing import get_context

import numpy as np
import torch
from torch import nn

SIDE = 47
SHARED = 12
FRONTS = 36
FEATURES = 2 * SIDE + SHARED + 2 * FRONTS
HEAD = 5  # map, game, turn, line, result
HIDDEN = 32
NETWORKS = 4
FOLDS = 3
EPOCHS = 5
LAMBDA = 0.8
# The share of the positions of games in a fit. Those of one game are alike.
SHARE = 1 / 3


def differences(rows, side):
    own, other = rows[:, :side], rows[:, side : 2 * side]
    return np.c_[own - other, own + other]


def inputs(rows):
    shared = rows[:, 2 * SIDE : 2 * SIDE + SHARED]
    return np.c_[differences(rows, SIDE), shared, differences(rows[:, 2 * SIDE + SHARED :], FRONTS)]


class Network(nn.Module):
    def __init__(self):
        super().__init__()
        self.first = nn.Linear(FEATURES, HIDDEN)
        self.second = nn.Linear(HIDDEN, HIDDEN)
        self.output = nn.Linear(HIDDEN, 1)
        self.direct = nn.Linear(FEATURES, 1)
        self.dropout = nn.Dropout(0.1)
        nn.init.zeros_(self.direct.weight)

    def forward(self, x):
        y = torch.relu(self.first(self.dropout(x)))
        y = torch.relu(self.second(self.dropout(y)))
        return (self.output(y) + self.direct(x))[:, 0]


def fit(task):
    """Fit to the rows `select`, and predict all rows."""
    select, target, seed = task
    torch.set_num_threads(1)
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    network = Network()
    optimizer = torch.optim.AdamW(network.parameters(), lr=2e-3, weight_decay=0.01)
    batches = len(select) // 256
    schedule = torch.optim.lr_scheduler.OneCycleLR(
        optimizer, 2e-3, total_steps=EPOCHS * batches + 1, pct_start=0.15
    )
    for _ in range(EPOCHS):
        order = rng.permutation(select)
        for batch in range(batches):
            rows = order[batch * 256 : (batch + 1) * 256]
            y = torch.from_numpy(target[rows])
            loss = ((torch.tanh(network(torch.from_numpy(X[rows]))) - y) ** 2).mean()
            optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(network.parameters(), 1.0)
            optimizer.step()
            schedule.step()
    network.eval()
    with torch.no_grad():
        output = network(torch.from_numpy(X)).numpy()
    return {name: value.detach().numpy() for name, value in network.named_parameters()}, output


def lambda_targets(head, chances):
    """The mix of later chances to win and the result, for each position."""
    out = head[:, 4].copy()
    game = np.flatnonzero(head[:, 3] == 0)
    order = game[np.lexsort((head[game, 2], head[game, 1]))]
    later = None
    for index, row in zip(range(len(order) - 1, -1, -1), order[::-1]):
        last = later is None or head[order[index + 1], 1] != head[row, 1]
        if not last:
            # The other seat moves in the next position.
            later = -((1 - LAMBDA) * chances[order[index + 1]] + LAMBDA * later)
        else:
            later = head[row, 4]
        out[row] = later
    return out.astype(np.float32)


def report(name, head, output):
    error = (np.tanh(output) - head[:, 4]) ** 2
    for line, kind in enumerate(["games", "lines"]):
        if (head[:, 3] == line).any():
            print(f"{name}: held-out error {error[head[:, 3] == line].mean():.4f} in {kind}")


def pack(networks, shift, scale):
    parts = [[len(networks)], shift, scale]
    for weights in networks:
        parts += [
            weights["first.weight"].T,
            weights["first.bias"],
            weights["second.weight"].T,
            weights["second.bias"],
            weights["output.weight"][0],
            weights["direct.weight"][0],
            weights["output.bias"] + weights["direct.bias"],
        ]
    return np.concatenate([np.ravel(part) for part in parts]).astype("<f4")


def main():
    global X
    out, rows_out, *paths = sys.argv[1:]
    data = np.concatenate([np.fromfile(path, "<f4").reshape(-1, HEAD + FEATURES) for path in paths])
    head, rows = data[:, :HEAD].astype(np.float64), data[:, HEAD:]
    X = inputs(rows)
    # An input that never changes gets no weight. A Stealth is one: self-play
    # bans it.
    shift, scale = X.mean(0), np.where(X.std(0) > 0, 1 / (X.std(0) + 0.05), 0)
    X = np.clip((X - shift) * scale, -6, 6).astype(np.float32)

    rng = np.random.default_rng(1)
    used = (head[:, 3] == 1) | (rng.random(len(X)) < SHARE)
    maps = rng.permutation(np.unique(head[:, 0]))
    fold = np.isin(head[:, 0], maps[::FOLDS]) + 2 * np.isin(head[:, 0], maps[1::FOLDS])
    print(f"{len(X)} positions, {used.sum()} in the fit, {len(maps)} maps")

    def held_out(pool, target):
        tasks = [(np.flatnonzero(used & (fold != k)), target, k) for k in range(FOLDS)]
        output = np.zeros(len(X), np.float32)
        for k, (_, values) in enumerate(pool.map(fit, tasks, 1)):
            output[fold == k] = values[fold == k]
        return output

    with get_context("fork").Pool(NETWORKS) as pool:
        output = held_out(pool, head[:, 4].astype(np.float32))
        report("result", head, output)
        target = lambda_targets(head, np.tanh(output))
        report("lambda", head, held_out(pool, target))
        fitted = pool.map(fit, [(np.flatnonzero(used), target, seed) for seed in range(NETWORKS)], 1)
    pack([weights for weights, _ in fitted], shift, scale).tofile(out)
    some = np.linspace(0, len(X) - 1, 8).astype(int)
    values = np.mean([values[some] for _, values in fitted], 0)
    np.c_[rows[some], values].astype("<f4").tofile(rows_out)


if __name__ == "__main__":
    main()
