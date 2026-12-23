use bench::benchmarks::{ai, awvm, replay, seek, server};
use criterion::criterion_main;

criterion_main!(
    ai::criterion_benches::ai_benches,
    awvm::criterion_benches::awvm_benches,
    ai::late_game::criterion_benches::late_game_benches,
    replay::criterion_benches::replay_benches,
    seek::criterion_benches::seek_benches,
    server::criterion_benches::server_benches
);
