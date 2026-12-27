<?php

declare(strict_types=1);

namespace Digifact\Fel;

/**
 * Base exception for all Digifact FEL SDK errors.
 */
class DigifactException extends \RuntimeException
{
    // INT-003 is left out although Digifact's catalogue calls it retryable: it also answers "document not found".
    private const RETRYABLE_CODE_ERRORS = ['INT-001', 'INT-002', 'INT-004', 'GOV-001', 'GOV-002'];

    protected ?int $apiCode;
    protected array $raw;
    protected bool $retryable;

    public function __construct(
        string $message,
        ?int $apiCode = null,
        array $raw = [],
        ?\Throwable $previous = null,
        bool $retryable = false
    ) {
        $this->apiCode = $apiCode;
        $this->raw = $raw;
        $codeError = $this->getCodeError();
        $this->retryable = $retryable || in_array($codeError, self::RETRYABLE_CODE_ERRORS, true);
        if ($codeError !== null) {
            $message = rtrim("$message\n\n[$codeError] {$this->getMessageGlobal()}");
        }
        parent::__construct($message, 0, $previous);
    }

    /**
     * Code from Digifact's global error catalogue (e.g. "FEC-001"), or null when the API omits it.
     */
    public function getCodeError(): ?string
    {
        return $this->globalField('codeError');
    }

    public function getMessageGlobal(): ?string
    {
        return $this->globalField('messageGlobal');
    }

    public function getDescriptionGlobal(): ?string
    {
        return $this->globalField('descriptionGlobal');
    }

    /**
     * Certification answers "codeError"; cancellation answers "CodeError".
     */
    private function globalField(string $name): ?string
    {
        $value = ($this->raw[$name] ?? null) ?: ($this->raw[ucfirst($name)] ?? null);
        return $value ? (string)$value : null;
    }

    public function getApiCode(): ?int
    {
        return $this->apiCode;
    }

    public function getRaw(): array
    {
        return $this->raw;
    }

    /**
     * Whether the same request may succeed if sent again (HTTP 5xx or a transient global code).
     */
    public function isRetryable(): bool
    {
        return $this->retryable;
    }
}


