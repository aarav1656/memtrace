"""
bcs.py: minimal BCS encoder + Sui TransactionData builder for a single MoveCall.

BCS (Binary Canonical Serialization) is the wire format Sui hashes and signs. The
high-level @mysten/sui SDK builds this in TypeScript; here we build exactly the bytes
needed for one `package::module::function` programmable call so a pure-Python agent can
sign and submit a checkpoint without the `sui` CLI or any third-party dependency.

We encode the V1 TransactionData enum:
  TransactionData::V1(TransactionDataV1 {
    kind: TransactionKind::ProgrammableTransaction(ProgrammableTransaction),
    sender: address,
    gas_data: GasData { payment: vector<ObjectRef>, owner, price, budget },
    expiration: TransactionExpiration::None,
  })

The ProgrammableTransaction holds CallArg inputs and a single Command::MoveCall.
Object args are passed as shared (anchor) / immutable (clock) / owned (cap) refs.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List


def uleb128(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def u64(n: int) -> bytes:
    return int(n).to_bytes(8, "little")


def vec_bytes(items: List[bytes]) -> bytes:
    return uleb128(len(items)) + b"".join(items)


def bcs_vector_u8(data: bytes) -> bytes:
    return uleb128(len(data)) + data


def bcs_string(s: str) -> bytes:
    b = s.encode("utf-8")
    return uleb128(len(b)) + b


def addr_bytes(addr: str) -> bytes:
    h = addr[2:] if addr.startswith("0x") else addr
    h = h.rjust(64, "0")
    return bytes.fromhex(h)


@dataclass
class ObjectRef:
    object_id: str
    version: int
    digest: str  # base58 string


def _b58_decode(s: str) -> bytes:
    alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    num = 0
    for ch in s:
        num = num * 58 + alphabet.index(ch)
    full = num.to_bytes((num.bit_length() + 7) // 8, "big") if num else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\x00" * pad + full


def _object_ref_bytes(ref: ObjectRef) -> bytes:
    # ObjectID(32) || SequenceNumber(u64) || ObjectDigest(vector<u8> of 32 bytes)
    digest = _b58_decode(ref.digest)
    return addr_bytes(ref.object_id) + u64(ref.version) + bcs_vector_u8(digest)


# ---- CallArg encoding ----
# CallArg enum: 0 = Pure(vector<u8>), 1 = Object(ObjectArg)
# ObjectArg enum: 0 = ImmOrOwnedObject(ObjectRef), 1 = SharedObject{ id, initial_shared_version:u64, mutable:bool }, 2 = Receiving(ObjectRef)


def call_arg_pure(data: bytes) -> bytes:
    return bytes([0]) + bcs_vector_u8(data)


def call_arg_owned(ref: ObjectRef) -> bytes:
    return bytes([1]) + bytes([0]) + _object_ref_bytes(ref)


def call_arg_shared(object_id: str, initial_shared_version: int, mutable: bool) -> bytes:
    return (
        bytes([1])
        + bytes([1])
        + addr_bytes(object_id)
        + u64(initial_shared_version)
        + bytes([1 if mutable else 0])
    )


# ---- Argument enum (used inside Command::MoveCall) ----
# 0 = GasCoin, 1 = Input(u16), 2 = Result(u16), 3 = NestedResult(u16,u16)


def arg_input(idx: int) -> bytes:
    return bytes([1]) + idx.to_bytes(2, "little")


@dataclass
class MoveCall:
    package: str
    module: str
    function: str
    type_args: List[bytes]  # each already-encoded TypeTag (we use none)
    arg_indices: List[int]  # indices into the inputs list


def _command_move_call(mc: MoveCall) -> bytes:
    # Command enum variant 0 = MoveCall(ProgrammableMoveCall)
    out = bytearray()
    out += bytes([0])
    out += addr_bytes(mc.package)
    out += bcs_string(mc.module)
    out += bcs_string(mc.function)
    out += vec_bytes(mc.type_args)  # type arguments (TypeTag list)
    out += vec_bytes([arg_input(i) for i in mc.arg_indices])
    return bytes(out)


def build_programmable_tx_data(
    sender: str,
    inputs: List[bytes],  # already-encoded CallArg bytes
    move_call: MoveCall,
    gas_payment: List[ObjectRef],
    gas_owner: str,
    gas_price: int,
    gas_budget: int,
) -> bytes:
    """Build BCS bytes of TransactionData::V1 for a single MoveCall PTB."""
    ptb = bytearray()
    ptb += vec_bytes(inputs)  # inputs: vector<CallArg>
    ptb += vec_bytes([_command_move_call(move_call)])  # commands: vector<Command>

    kind = bytes([0]) + bytes(ptb)  # TransactionKind::ProgrammableTransaction

    gas_data = bytearray()
    gas_data += vec_bytes([_object_ref_bytes(r) for r in gas_payment])
    gas_data += addr_bytes(gas_owner)
    gas_data += u64(gas_price)
    gas_data += u64(gas_budget)

    tx_v1 = bytearray()
    tx_v1 += kind
    tx_v1 += addr_bytes(sender)
    tx_v1 += bytes(gas_data)
    tx_v1 += bytes([0])  # TransactionExpiration::None

    return bytes([0]) + bytes(tx_v1)  # TransactionData enum variant 0 = V1


def intent_message(tx_data_bcs: bytes) -> bytes:
    """Sui intent prefix for a user transaction: scope=0(TransactionData), version=0, app=0."""
    return bytes([0, 0, 0]) + tx_data_bcs
