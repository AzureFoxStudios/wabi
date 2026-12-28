use proptest::prelude::*;

use crate::commit_index::record::CommitIndexEntry;
use crate::format::record::{payload_crc32c, RecordHeader, RecordKind};

proptest! {
    #[test]
    fn record_encode_decode_round_trip(
        commit_seq in 0u64..1_000_000,
        payload_len in 0u32..1024,
        stream_hash_0 in any::<u8>(),
        stream_hash_15 in any::<u8>(),
        payload_seed in any::<u32>(),
    ) {
        let mut stream_id_hash = [0u8; 16];
        stream_id_hash[0] = stream_hash_0;
        stream_id_hash[15] = stream_hash_15;
        let payload: Vec<u8> = (0..payload_len).map(|i| (payload_seed.wrapping_add(i)) as u8).collect();
        let crc = payload_crc32c(&payload);
        let header = RecordHeader::new(RecordKind::Event, commit_seq, stream_id_hash, payload_len, crc);
        let encoded = header.encode();
        let decoded = RecordHeader::decode(&encoded).unwrap();
        assert_eq!(header, decoded);
    }
}

proptest! {
    #[test]
    fn commit_index_encode_decode_round_trip(
        commit_seq in 0u64..100_000,
        caller_user_id in 0u64..10_000,
        has_idem in prop::bool::weighted(0.5),
    ) {
        let mut device_hash = [0u8; 16];
        device_hash[0] = (commit_seq & 0xFF) as u8;
        let mut cmd_hash = [0u8; 16];
        cmd_hash[0] = ((commit_seq >> 8) & 0xFF) as u8;
        let idem_hash = if has_idem {
            let mut h = [0u8; 32];
            h[0] = (commit_seq & 0xFF) as u8;
            Some(h)
        } else {
            None
        };
        let entry = CommitIndexEntry {
            commit_seq,
            timestamp_micros: 1_718_901_234_567_890i64,
            caller_user_id,
            caller_device_id_hash: device_hash,
            command_name_hash: cmd_hash,
            has_idempotency_key: has_idem,
            idempotency_key_hash: idem_hash,
            event_refs: vec![],
            payload_hashes: vec![],
        };
        let encoded = entry.encode();
        let decoded = CommitIndexEntry::decode(&encoded).unwrap();
        assert_eq!(entry, decoded);
    }
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn commit_index_round_trip_with_idem() {
        let entry = CommitIndexEntry {
            commit_seq: 42,
            timestamp_micros: 1_718_901_234_567_890,
            caller_user_id: 123,
            caller_device_id_hash: [1u8; 16],
            command_name_hash: [2u8; 16],
            has_idempotency_key: true,
            idempotency_key_hash: Some([3u8; 32]),
            event_refs: vec![],
            payload_hashes: vec![[4u8; 32]],
        };
        let bytes = entry.encode();
        let decoded = CommitIndexEntry::decode(&bytes).unwrap();
        assert_eq!(entry, decoded);
    }
}
