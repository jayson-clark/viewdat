//! The in-memory channel backend: what it keeps, and its expansion cache.

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use viewdat::{ChannelBackend, MemoryBackend};

#[tokio::test(start_paused = true)]
async fn memory_backend_keeps_the_last_n_or_the_last_ttl_whichever_keeps_more() {
    let b = MemoryBackend::new().replay_retention(2, Duration::from_secs(60), 100);
    for _ in 0..5 {
        b.publish("c", "[]".into()).await.unwrap();
    }
    // All five are younger than a minute.
    assert_eq!(b.replay("c", 0, 1000).await.unwrap().unwrap().len(), 5);
    assert_eq!(b.age("other").await.unwrap(), None);
    tokio::time::advance(Duration::from_secs(61)).await;
    assert_eq!(b.age("c").await.unwrap(), Some(61_000));
    assert!(b.replay("c", 0, 1000).await.unwrap().is_none());
    let kept = b.replay("c", 3, 1000).await.unwrap().unwrap();
    assert_eq!(kept.iter().map(|x| x.seq).collect::<Vec<_>>(), vec![4, 5]);
    assert_eq!(b.replay("c", 5, 1000).await.unwrap().unwrap().len(), 0);
    assert!(b.replay("c", 6, 1000).await.unwrap().is_none());
    assert_eq!(b.seq("never").await.unwrap(), 0);
}

#[tokio::test(start_paused = true)]
async fn memory_backend_single_flights_expansions_and_expires_them() {
    let b = MemoryBackend::new().expansion_cache(Duration::from_secs(30), 10);
    let calls = Arc::new(AtomicUsize::new(0));
    let compute = |calls: Arc<AtomicUsize>| {
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(10)).await;
            "v".to_owned()
        }) as futures::future::BoxFuture<'static, String>
    };
    let (x, y) = tokio::join!(
        b.expansion("k".into(), compute(calls.clone())),
        b.expansion("k".into(), compute(calls.clone()))
    );
    assert_eq!((&*x.unwrap(), &*y.unwrap()), ("v", "v"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    tokio::time::advance(Duration::from_secs(31)).await;
    b.expansion("k".into(), compute(calls.clone()))
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
