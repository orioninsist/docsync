from markdown_merge.tokenizer import TokenCounter, count_tokens


def test_count_tokens() -> None:
    assert count_tokens("hello world") > 0


def test_explicit_encoding() -> None:
    counter = TokenCounter(model=None, encoding_name="o200k_base")

    assert counter.count("hello world") > 0

def test_tiktoken_pinned_minor_release() -> None:
    from importlib.metadata import version

    assert version("tiktoken").startswith("0.14.")


def test_unicode_and_special_token_round_trip() -> None:
    counter = TokenCounter(model=None, encoding_name="o200k_base")
    text = "Documentation: Türkçe 日本語 <|endoftext|>"
    assert counter.decode_bytes(counter.encode(text)) == text.encode("utf-8")
    assert counter.count(text) > 0
