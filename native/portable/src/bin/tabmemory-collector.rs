use std::io;
use tabmemory_portable::{query, run_collector, self_test, support_dir};

fn main() -> io::Result<()> {
    match std::env::args().nth(1).as_deref() {
        Some("--serve") => run_collector(&support_dir()?),
        Some("--read") => {
            println!("{}", query(&support_dir()?)?);
            Ok(())
        }
        Some("--self-test") => {
            self_test()?;
            println!("Collector self-test passed.");
            Ok(())
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Usage: tabmemory-collector --serve | --read | --self-test",
        )),
    }
}
