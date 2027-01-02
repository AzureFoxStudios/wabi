use tokio::sync::mpsc::{error::TryRecvError, Receiver};

/// Peekable receiver for polling transport
/// It is a thin wrapper around a [`Receiver`](tokio::sync::mpsc::Receiver) that allows to peek the next packet without consuming it
///
/// Its main goal is to be able to peek the next packet without consuming it to calculate the
/// packet length when using polling transport to check if it fits according to the max_payload setting
pub struct PeekableReceiver<T> {
    rx: Receiver<T>,
    next: Option<T>,
    /// Who hears what is taken out.
    taken: Option<Box<dyn Fn(&T) + Send>>,
}
impl<T> PeekableReceiver<T> {
    pub fn new(rx: Receiver<T>) -> Self {
        Self { rx, next: None, taken: None }
    }
    pub fn telling(rx: Receiver<T>, taken: impl Fn(&T) + Send + 'static) -> Self {
        Self { taken: Some(Box::new(taken)), ..Self::new(rx) }
    }
    pub fn peek(&mut self) -> Option<&T> {
        if self.next.is_none() {
            self.next = self.rx.try_recv().ok();
        }
        self.next.as_ref()
    }
    pub async fn recv(&mut self) -> Option<T> {
        let item = match self.next.take() {
            Some(item) => Some(item),
            None => self.rx.recv().await,
        };
        self.tell(item.as_ref());
        item
    }
    pub fn try_recv(&mut self) -> Result<T, TryRecvError> {
        let item = match self.next.take() {
            Some(item) => Ok(item),
            None => self.rx.try_recv(),
        };
        self.tell(item.as_ref().ok());
        item
    }
    fn tell(&self, item: Option<&T>) {
        if let (Some(taken), Some(item)) = (&self.taken, item) {
            taken(item);
        }
    }

    pub fn close(&mut self) {
        self.rx.close()
    }
}

impl<T: std::fmt::Debug> std::fmt::Debug for PeekableReceiver<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeekableReceiver").field("rx", &self.rx).field("next", &self.next).finish()
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::Mutex;

    #[tokio::test]
    async fn peek() {
        use super::PeekableReceiver;
        use crate::packet::Packet;
        use tokio::sync::mpsc::channel;

        let (tx, rx) = channel(1);
        let rx = Mutex::new(PeekableReceiver::new(rx));
        let mut rx = rx.lock().await;

        assert!(rx.peek().is_none());

        tx.send(Packet::Ping).await.unwrap();
        assert_eq!(rx.peek(), Some(&Packet::Ping));
        assert_eq!(rx.recv().await, Some(Packet::Ping));
        assert!(rx.peek().is_none());

        tx.send(Packet::Pong).await.unwrap();
        assert_eq!(rx.peek(), Some(&Packet::Pong));
        assert_eq!(rx.recv().await, Some(Packet::Pong));
        assert!(rx.peek().is_none());

        tx.send(Packet::Close).await.unwrap();
        assert_eq!(rx.peek(), Some(&Packet::Close));
        assert_eq!(rx.recv().await, Some(Packet::Close));
        assert!(rx.peek().is_none());

        tx.send(Packet::Close).await.unwrap();
        assert_eq!(rx.peek(), Some(&Packet::Close));
        assert_eq!(rx.recv().await, Some(Packet::Close));
        assert!(rx.peek().is_none());
    }
}
