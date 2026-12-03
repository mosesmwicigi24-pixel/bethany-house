<?php

namespace App\Services\Auth\ManagedDevice;

use RuntimeException;

/** A deliberately non-specific denial, separate from infrastructure errors. */
final class ProofRejected extends RuntimeException {}
