// SPDX-License-Identifier: Apache-2.0
// Wire projection adapted from xai-org/grok-build 2bdd1d6a, types/output.rs.
// Only authorized document bytes enter the worker. It has no filesystem API.
mod pdf;

use serde::Serialize;
use std::io::{self, Read};

#[derive(Debug, Serialize)]
struct PdfPageImage {
    data: String,
    mime_type: String,
    page_number: usize,
}

#[derive(Debug, Serialize)]
struct PdfPageImages {
    pages: Vec<PdfPageImage>,
    total_pages: usize,
    file_size: usize,
}

#[derive(Debug, Serialize)]
struct FileContent {
    content: String,
    raw_output: String,
    total_lines: usize,
}

#[derive(Debug, Serialize)]
enum ReadFileOutput {
    FileContent(FileContent),
    PdfPageImages(PdfPageImages),
    FileReadError(String),
}

fn read() -> Result<ReadFileOutput, String> {
    let mut args = std::env::args().skip(1);
    let format = args.next();
    let pages = args.next();
    if args.next().is_some() {
        return Err("Unexpected PDF arguments".into());
    }
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(pdf::MAX_PDF_BYTES as u64 + 1)
        .read_to_end(&mut input)
        .map_err(|_| "Unable to read PDF bytes")?;
    pdf::handle_pdf(input, pages.as_deref(), format.as_deref())
}

fn main() -> Result<(), serde_json::Error> {
    let output = std::panic::catch_unwind(read)
        .unwrap_or_else(|_| Err("PDF processing failed".into()))
        .unwrap_or_else(ReadFileOutput::FileReadError);
    serde_json::to_writer(io::stdout().lock(), &output)
}
