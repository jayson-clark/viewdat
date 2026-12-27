//! The parsed batches kept for replays: clients that reconnect after an outage are all sent the same ones.

use super::*;
use hub::Plan;

/// Most plans kept.
const MAX_PLANS: usize = 1000;
/// Most bytes of JSON the kept plans came from.
const MAX_PLAN_BYTES: usize = 1024 * 1024;

/// Plans by channel and seq. The oldest go first.
#[derive(Default)]
pub(super) struct Plans {
    map: HashMap<(Arc<str>, u64), Arc<Plan>>,
    order: VecDeque<(Arc<str>, u64)>,
    bytes: usize,
}

impl Plans {
    /// The plan of `batch`, if it is kept.
    pub(super) fn get(&self, batch: &PublishedBatch) -> Option<Arc<Plan>> {
        let plan = self.map.get(&(batch.channel.clone(), batch.seq))?;
        // A backend that lost its data numbers a channel's batches from the start again.
        (plan.batch.ops == batch.ops).then(|| plan.clone())
    }

    pub(super) fn keep(&mut self, plan: &Arc<Plan>) {
        let size = plan.batch.ops.len();
        if size > MAX_PLAN_BYTES {
            return;
        }
        let key = (plan.batch.channel.clone(), plan.batch.seq);
        self.bytes += size;
        match self.map.insert(key.clone(), plan.clone()) {
            Some(old) => self.bytes -= old.batch.ops.len(),
            None => self.order.push_back(key),
        }
        while self.order.len() > MAX_PLANS || self.bytes > MAX_PLAN_BYTES {
            let Some(old) = self.order.pop_front().and_then(|k| self.map.remove(&k)) else {
                return;
            };
            self.bytes -= old.batch.ops.len();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(channel: &str, seq: u64, ops: &str) -> Arc<Plan> {
        let batch = PublishedBatch {
            channel: channel.into(),
            seq,
            ops: ops.into(),
        };
        Arc::new(Plan {
            batch,
            ops: Vec::new(),
            dims: 0,
            renders: AtomicU32::new(0),
            sections: Vec::new(),
            names_key: String::new(),
        })
    }

    #[test]
    fn keeps_the_latest_within_its_limits() {
        let mut plans = Plans::default();
        for seq in 1..=MAX_PLANS as u64 + 5 {
            plans.keep(&plan("a", seq, "[]"));
        }
        assert_eq!((plans.map.len(), plans.order.len()), (MAX_PLANS, MAX_PLANS));
        assert!(plans.get(&plan("a", 5, "[]").batch).is_none());
        assert!(plans.get(&plan("a", 6, "[]").batch).is_some());
        assert!(plans.get(&plan("b", 6, "[]").batch).is_none());
        // Another batch of the same seq.
        assert!(plans.get(&plan("a", 6, "[1]").batch).is_none());
        plans.keep(&plan("a", 6, "[1]"));
        assert!(plans.get(&plan("a", 6, "[1]").batch).is_some());
        assert_eq!(plans.bytes, 2 * MAX_PLANS + 1);

        plans.keep(&plan("big", 1, &" ".repeat(MAX_PLAN_BYTES)));
        assert_eq!((plans.map.len(), plans.bytes), (1, MAX_PLAN_BYTES));
        plans.keep(&plan("bigger", 1, &" ".repeat(MAX_PLAN_BYTES + 1)));
        assert_eq!((plans.map.len(), plans.bytes), (1, MAX_PLAN_BYTES));
    }
}
