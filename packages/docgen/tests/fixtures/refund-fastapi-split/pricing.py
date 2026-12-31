from policy import STANDARD_FEE_CENTS


def refund(total_cents: int, premium: bool) -> int:
    if premium:
        return total_cents
    return max(0, total_cents - STANDARD_FEE_CENTS)
