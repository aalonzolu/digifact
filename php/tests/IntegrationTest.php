<?php

declare(strict_types=1);

use PHPUnit\Framework\TestCase;
use Digifact\Fel\DigifactClient;
use Digifact\Fel\DigifactException;
use Digifact\Fel\DigifactValidationException;
use Digifact\Fel\DteBuilder;
use Digifact\Fel\DteResult;
use Digifact\Fel\TaxHelper;

/**
 * Integration tests for the Digifact FEL PHP SDK.
 *
 * Requires environment variables:
 *   DIGIFACT_TAXID, DIGIFACT_USERNAME, DIGIFACT_PASSWORD
 *
 * If not set, all integration tests are skipped.
 */
class IntegrationTest extends TestCase
{
    private static ?DigifactClient $client = null;
    private static bool $skip = false;
    private static string $skipReason = '';

    public static function setUpBeforeClass(): void
    {
        $taxid    = getenv('DIGIFACT_TAXID')    ?: '';
        $username = getenv('DIGIFACT_USERNAME') ?: '';
        $password = getenv('DIGIFACT_PASSWORD') ?: '';

        if (!$taxid || !$username || !$password) {
            self::$skip = true;
            self::$skipReason = 'Set DIGIFACT_TAXID, DIGIFACT_USERNAME, DIGIFACT_PASSWORD to run integration tests';
            return;
        }

        self::$client = new DigifactClient([
            'taxid'       => $taxid,
            'username'    => $username,
            'password'    => $password,
            'environment' => strtolower(getenv('DIGIFACT_ENVIRONMENT') ?: 'test'),
        ]);
    }

    private function requireClient(): DigifactClient
    {
        if (self::$skip) {
            $this->markTestSkipped(self::$skipReason);
        }
        return self::$client;
    }

    // ── Upstream outages ─────────────────────────────────────────────────────
    // One SAT-side failure currently has no SDK-side workaround. The helper
    // matches it narrowly so that any *other* failure of the same test still
    // fails the run.

    private const CANCEL_SAT_SKIP = "Upstream: SAT's anulación transmission is failing (Codigo 9019, "
        . "'Error al transmitir anulación a SAT'). Certification is unaffected.";

    private function isSatCancelOutage(DigifactException $e): bool
    {
        return str_contains($e->getMessage(), '9019')
            || (string) (($e->getRaw()['Codigo'] ?? '')) === '9019';
    }

    // ── Unit tests (no credentials required) ─────────────────────────────────

    public function testPadTaxid(): void
    {
        $this->assertSame('000012345678', TaxHelper::padTaxid('12345678'));
        $this->assertSame('000012345678', TaxHelper::padTaxid('000012345678'));
        $this->assertSame('000012345678', TaxHelper::padTaxid('GT.000012345678'));
    }

    public function testCalcIva(): void
    {
        [$taxable, $iva] = TaxHelper::calcIva('112');
        $this->assertSame('100.000000', $taxable);
        $this->assertSame('12.000000', $iva);
    }

    public function testCalcIvaPartial(): void
    {
        [$taxable, $iva] = TaxHelper::calcIva('100');
        // taxable + iva should equal 100
        $sum = bcadd($taxable, $iva, 6);
        $this->assertSame('100.000000', $sum);
    }

    public function testFmt(): void
    {
        $this->assertSame('1.000000', TaxHelper::fmt('1'));
        $this->assertSame('100.123457', TaxHelper::fmt('100.1234567'));
    }

    public function testDteResultFromArray(): void
    {
        $result = DteResult::fromArray([
            'authNumber'     => 'AAA-BBB',
            'batch'          => 'SERIE1',
            'serial'         => '12345',
            'issuedTimeStamp' => '2026-03-18T21:40:14',
        ]);
        $this->assertSame('AAA-BBB', $result->authNumber);
        $this->assertSame('SERIE1', $result->series);
        $this->assertSame('12345', $result->number);
        $this->assertSame('2026-03-18 21:40:14', $result->issueDateTime);
    }

    public function testCalcFuelLine(): void
    {
        $r = TaxHelper::calcFuelLine('1', '35.00', '4.70');
        $this->assertSame('1.000000',  $r['qty']);
        $this->assertSame('35.000000', $r['price']);
        $this->assertSame('35.000000', $r['lineTotal']);
        $this->assertSame('27.053571', $r['taxable']);
        $this->assertSame('3.246429',  $r['iva']);
        $this->assertSame('4.700000',  $r['petrol']);
    }

    public function testCalcFuelLineTaxablePlusIvaEqualsGross(): void
    {
        $r   = TaxHelper::calcFuelLine('2', '53.00', '3.00');
        $sum = bcadd($r['taxable'], $r['iva'], 6);
        // taxable + iva must equal qty × net (= 100.00)
        $this->assertSame('100.000000', $sum);
        // lineTotal = qty × price = 2 × 53.00
        $this->assertSame('106.000000', $r['lineTotal']);
    }

    public function testBuyerNitFullDetails(): void
    {
        $buyer = DteBuilder::buyerNit(
            '12345678',
            'EMPRESA EJEMPLO S.A.',
            '6 AV 6-48 ZONA 9',
            '01009',
            'GUATEMALA',
            'GUATEMALA',
            'GT',
            'test@example.com'
        );
        $this->assertSame('12345678', $buyer['TaxID']);
        $this->assertSame('EMPRESA EJEMPLO S.A.', $buyer['Name']);
        $this->assertSame('6 AV 6-48 ZONA 9', $buyer['AddressInfo']['Address']);
        $this->assertSame('01009', $buyer['AddressInfo']['City']);
        $this->assertSame('test@example.com', $buyer['Contact']['EmailList']['Email'][0]);
    }

    // ── Unit: CUI response parsing ────────────────────────────────────────────

    /**
     * A SHARED_GETINFOCUI payload shaped exactly like the real one, with the CUI and
     * the name replaced by placeholders — SAT returns real personal data, which must
     * not be committed. The " ," spacing quirk is reproduced on purpose.
     */
    private const CUI_RESPONSE = [
        'REQUEST_DATA' => [['Respuesta' => 1, 'Codigo' => 1, 'Procesador' => 'GT-PSQL-Backend']],
        'RESPONSE'     => [[
            'PAIS'   => 'GT',
            'CUI'    => '1234567890123',
            'NOMBRE' => 'PEREZ LOPEZ , JUAN CARLOS',
            'STATUS' => 'A',
        ]],
    ];

    private function invokeParseCuiResponse(string $cui, mixed $data): array
    {
        $client = new DigifactClient(['taxid' => '12345678', 'username' => 'U', 'password' => 'P']);
        $m = new \ReflectionMethod($client, 'parseCuiResponse');
        $m->setAccessible(true);
        return $m->invoke($client, $cui, $data);
    }

    public function testCuiParseTidiesSpaceBeforeComma(): void
    {
        // SAT's comma is kept; only the stray space before it goes.
        $info = $this->invokeParseCuiResponse('1234567890123', self::CUI_RESPONSE);
        $this->assertSame('PEREZ LOPEZ, JUAN CARLOS', $info['name']);
        $this->assertSame('1234567890123', $info['cui']);
        $this->assertSame('A', $info['status']);
    }

    public function testCuiParseUnwrapsEveryEnvelopeShape(): void
    {
        $expected = ['cui' => '1234567890123', 'name' => 'PEREZ LOPEZ, JUAN CARLOS', 'status' => 'A'];
        // Full envelope, bare list, and a single row must all normalize the same.
        $this->assertSame($expected, $this->invokeParseCuiResponse('1234567890123', self::CUI_RESPONSE));
        $this->assertSame($expected, $this->invokeParseCuiResponse('1234567890123', self::CUI_RESPONSE['RESPONSE']));
        $this->assertSame($expected, $this->invokeParseCuiResponse('1234567890123', self::CUI_RESPONSE['RESPONSE'][0]));
    }

    public function testCuiParseEmptyResponseYieldsEmptyName(): void
    {
        // An empty name is what makes lookupCui() raise DigifactNitNotFoundException.
        $this->assertSame('', $this->invokeParseCuiResponse('1234567890123', ['RESPONSE' => []])['name']);
        $this->assertSame('', $this->invokeParseCuiResponse('1234567890123', null)['name']);
        $this->assertSame('', $this->invokeParseCuiResponse('1234567890123', [])['name']);
    }

    public function testCuiParseToleratesNameVariants(): void
    {
        $cases = [
            'PEREZ LOPEZ, JUAN CARLOS'     => 'PEREZ LOPEZ, JUAN CARLOS', // already tidy
            'JUAN,PEREZ'                   => 'JUAN, PEREZ',              // no space after comma
            'ANA  MARIA ,  DE LEON GARCIA' => 'ANA MARIA, DE LEON GARCIA',
            'SIN COMA AQUI'                => 'SIN COMA AQUI',            // no comma at all
        ];
        foreach ($cases as $raw => $expected) {
            $info = $this->invokeParseCuiResponse('1234567890123', ['NOMBRE' => $raw, 'STATUS' => 'A']);
            $this->assertSame($expected, $info['name'], "raw: $raw");
        }
    }

    // ── Unit: petroleo_rates auto-fill / validation ───────────────────────────

    private function invokeApplyPetroleoRates(DigifactClient $client, array $items): array
    {
        $m = new \ReflectionMethod($client, 'applyPetroleoRates');
        $m->setAccessible(true);
        return $m->invoke($client, $items);
    }

    public function testPetroleoRatesFillsAmountFromRates(): void
    {
        $client = new DigifactClient([
            'taxid' => '12345678', 'username' => 'U', 'password' => 'P',
            'petroleo_rates' => ['1' => 4.70, '4' => 1.30],
        ]);
        $resolved = $this->invokeApplyPetroleoRates($client, [
            ['description' => 'SUPER',  'price' => 30.30, 'petroleo_code' => '1', 'type' => 'Bien'],
            ['description' => 'DIESEL', 'price' => 30.70, 'petroleo_code' => '4', 'type' => 'Bien'],
            ['description' => 'FILTRO', 'price' => 45.00, 'type' => 'Bien'],  // no code → untouched
        ]);
        $this->assertSame(4.70, $resolved[0]['petroleo_amount']);
        $this->assertSame(1.30, $resolved[1]['petroleo_amount']);
        $this->assertArrayNotHasKey('petroleo_amount', $resolved[2]);
    }

    public function testPetroleoRatesExplicitAmountNotOverwritten(): void
    {
        $client = new DigifactClient([
            'taxid' => '12345678', 'username' => 'U', 'password' => 'P',
            'petroleo_rates' => ['1' => 4.70],
        ]);
        $resolved = $this->invokeApplyPetroleoRates($client, [
            ['description' => 'SUPER', 'price' => 30.30, 'petroleo_code' => '1', 'petroleo_amount' => 9.99, 'type' => 'Bien'],
        ]);
        $this->assertSame(9.99, $resolved[0]['petroleo_amount']);
    }

    public function testPetroleoRatesMissingRaisesException(): void
    {
        $this->expectException(\Digifact\Fel\DigifactValidationException::class);
        $client = new DigifactClient([
            'taxid' => '12345678', 'username' => 'U', 'password' => 'P',
            // no rates configured
        ]);
        $this->invokeApplyPetroleoRates($client, [
            ['description' => 'SUPER', 'price' => 30.30, 'petroleo_code' => '1', 'type' => 'Bien'],
        ]);
    }

    public function testPetroleoRatesCodeNotInRatesRaisesException(): void
    {
        $this->expectException(\Digifact\Fel\DigifactValidationException::class);
        $client = new DigifactClient([
            'taxid' => '12345678', 'username' => 'U', 'password' => 'P',
            'petroleo_rates' => ['1' => 4.70],  // DIESEL not configured
        ]);
        $this->invokeApplyPetroleoRates($client, [
            ['description' => 'DIESEL', 'price' => 30.70, 'petroleo_code' => '4', 'type' => 'Bien'],
        ]);
    }



    public function testPetroleoRatesExemptCodeNeedsNoRate(): void
    {
        $client = new DigifactClient(['taxid' => '12345678', 'username' => 'U', 'password' => 'P']);
        $resolved = $this->invokeApplyPetroleoRates($client, [
            ['description' => 'DIESEL', 'price' => 27.00, 'petroleo_code' => '20'],
        ]);
        $this->assertArrayNotHasKey('petroleo_amount', $resolved[0]);
    }

    // ── Unit tests: Decreto 22-2026 fuel exemption ────────────────────────────

    private function getExemptFuelItems(): array
    {
        return [
            ['description' => 'SUPER',   'qty' => 2.5, 'price' => 30.00, 'petroleo_code' => '18'],
            ['description' => 'REGULAR', 'qty' => 1,   'price' => 28.00, 'petroleo_code' => '21'],
            ['description' => 'DIESEL',  'qty' => 1,   'price' => 27.00, 'petroleo_code' => '20'],
        ];
    }

    private function buildFuelPayload(array $items, ?array $frases = null): array
    {
        return DteBuilder::buildFactCombustible(
            '12345678', 'SELLER', 'ADDR', $this->getBuyer(), $items, 'GEN', null, null, null, $frases
        );
    }

    public function testExemptFuelItemCarriesBothTaxesAtZero(): void
    {
        [$iva, $petroleo] = $this->buildFuelPayload($this->getExemptFuelItems())['Items'][0]['Taxes']['Tax'];
        $this->assertSame(
            ['Code' => '2', 'Description' => 'IVA', 'TaxableAmount' => '75.000000', 'Amount' => '0.000000'],
            $iva
        );
        $this->assertSame(
            ['Code' => '18', 'Description' => 'PETROLEO', 'TaxableAmount' => '2.500000', 'Amount' => '0.000000'],
            $petroleo
        );
    }

    public function testExemptFuelTotalsIncludePetroleoAtZero(): void
    {
        $totals = $this->buildFuelPayload($this->getExemptFuelItems())['Totals'];
        $this->assertSame([
            ['Description' => 'IVA', 'Amount' => '0.000000'],
            ['Description' => 'PETROLEO', 'Amount' => '0.000000'],
        ], $totals['TotalTaxes']['TotalTax']);
        $this->assertSame('130.000000', $totals['GrandTotal']['InvoiceTotal']);
    }

    public function testExemptionFrasesFollowTheBaseFrase(): void
    {
        $payload = $this->buildFuelPayload($this->getExemptFuelItems());
        $this->assertSame([['1', '1'], ['9', '23'], ['4', '38']], $this->getFrasesFromPayload($payload));
    }

    public function testExemptionFrasesAddedToExplicitFrasesOnce(): void
    {
        $payload = $this->buildFuelPayload($this->getExemptFuelItems(), [
            ['tipo_frase' => '1', 'escenario' => '2'],
            ['tipo_frase' => '4', 'escenario' => '38'],
        ]);
        $this->assertSame([['1', '2'], ['4', '38'], ['9', '23']], $this->getFrasesFromPayload($payload));
    }

    public function testTaxedFuelGetsNoExemptionFrases(): void
    {
        $payload = $this->buildFuelPayload($this->getFuelItems());
        $this->assertSame([['1', '1']], $this->getFrasesFromPayload($payload));
    }

    public function testExemptFuelMixedWithTaxedItem(): void
    {
        $items   = $this->getExemptFuelItems();
        $items[] = ['description' => 'FILTRO', 'qty' => 1, 'price' => 56.00];
        $payload = $this->buildFuelPayload($items);
        $this->assertSame(
            [['Code' => '1', 'Description' => 'IVA', 'TaxableAmount' => '50.000000', 'Amount' => '6.000000']],
            $payload['Items'][3]['Taxes']['Tax']
        );
        $this->assertSame([
            ['Description' => 'IVA', 'Amount' => '6.000000'],
            ['Description' => 'PETROLEO', 'Amount' => '0.000000'],
        ], $payload['Totals']['TotalTaxes']['TotalTax']);
        $this->assertSame('186.000000', $payload['Totals']['GrandTotal']['InvoiceTotal']);
    }

    public function testExemptCodeIgnoresPetroleoAmount(): void
    {
        $payload = $this->buildFuelPayload([
            ['description' => 'SUPER', 'qty' => 1, 'price' => 30.00, 'petroleo_code' => '18', 'petroleo_amount' => 4.70],
        ]);
        $this->assertSame('0.000000', $payload['Items'][0]['Taxes']['Tax'][1]['Amount']);
        $this->assertSame('30.000000', $payload['Items'][0]['Totals']['TotalItem']);
    }

    public function testFuelExemptionAmountsAndLeyendas(): void
    {
        $items   = $this->getExemptFuelItems();
        $items[] = ['description' => 'FILTRO', 'qty' => 1, 'price' => 56.00];
        $this->assertSame([
            'iva'      => '15.60',
            'idp'      => '17.19',
            'leyendas' => [
                'Monto de exención temporal de IDP aplicada: Q 17.19, según Decreto Número 22-2026',
                'Monto de exención temporal de IVA aplicada: Q 15.60, según Decreto Número 22-2026',
            ],
        ], DteBuilder::fuelExemption($items));
    }

    public function testFuelExemptionWithoutExemptItems(): void
    {
        $this->assertSame(
            ['iva' => '0.00', 'idp' => '0.00', 'leyendas' => []],
            DteBuilder::fuelExemption($this->getFuelItems())
        );
    }

    // ── Unit tests: fuel frases ───────────────────────────────────────────────

    private function getBuyer(): array
    {
        return DteBuilder::buyerCf();
    }

    private function getFuelItems(): array
    {
        return [['description' => 'SUPER', 'qty' => 1, 'price' => 35.00,
                 'petroleo_amount' => 4.70, 'petroleo_code' => '1', 'type' => 'Bien']];
    }

    private function getFrasesFromPayload(array $payload): array
    {
        $ai = $payload['Seller']['AdditionlInfo'] ?? [];
        $frases = [];
        for ($i = 0; $i + 1 < count($ai); $i += 2) {
            $frases[] = [$ai[$i]['Value'], $ai[$i + 1]['Value']];
        }
        return $frases;
    }

    public function testNabnCarriesOnlyFrase917(): void
    {
        $payload = DteBuilder::buildFact('12345678', 'TEST', 'CALLE', $this->getBuyer(),
            [['description' => 'X', 'qty' => 1, 'price' => 100.0]], 'NABN');
        $this->assertSame([['9', '17']], $this->getFrasesFromPayload($payload));
    }

    public function testNonFuelInvoiceHasBaseFraseOnly(): void
    {
        $buyer = DteBuilder::buyerNit('12345678', 'TEST');
        $payload = DteBuilder::buildFact('12345678', 'TEST', 'CALLE', $buyer,
            [['description' => 'X', 'qty' => 1, 'price' => 100.0]]);
        $frases = $this->getFrasesFromPayload($payload);
        $this->assertCount(1, $frases, 'Regular invoice must have only the base frase');
        $this->assertNotContains(['9', '18'], $frases);
        $this->assertNotContains(['9', '19'], $frases);
    }

    public function testFuelFrasesExplicitReplacesBaseFrase(): void
    {
        $custom = [['tipo_frase' => '2', 'escenario' => '1']];
        $result = DteBuilder::resolveFuelFrases($custom, null, null);
        $this->assertCount(1, $result);
        $this->assertSame('2', $result[0]['tipo_frase']);
        $this->assertSame('1', $result[0]['escenario']);
    }

    public function testFuelFrasesEmptyListThrows(): void
    {
        $this->expectException(DigifactValidationException::class);
        DteBuilder::resolveFuelFrases([], null, null);
    }

    public function testFuelFrasesDeduplication(): void
    {
        $dupes = [
            ['tipo_frase' => '9', 'escenario' => '18'],
            ['tipo_frase' => '9', 'escenario' => '18'],
            ['tipo_frase' => '9', 'escenario' => '19'],
        ];
        $result = DteBuilder::resolveFuelFrases($dupes, null, null);
        $this->assertCount(2, $result);
    }

    public function testBuildFactCombustibleSellerHasAdditionlInfo(): void
    {
        $payload = DteBuilder::buildFactCombustible(
            '12345678', 'SELLER', 'ADDR',
            $this->getBuyer(), $this->getFuelItems()
        );
        $ai = $payload['Seller']['AdditionlInfo'] ?? [];
        $this->assertNotEmpty($ai, 'Seller.AdditionlInfo must be present for fuel invoice');
        $this->assertSame('TipoFrase', $ai[0]['Name'], 'first entry must be TipoFrase');
        $this->assertSame('1', $ai[0]['Value']);
        $this->assertSame('1', $ai[0]['Data']);
        $this->assertSame('Escenario', $ai[1]['Name']);
        $this->assertSame('1', $ai[1]['Data']);
    }

    public function testBuildFactCombustibleSendsOnlyTheBaseFraseByDefault(): void
    {
        $payload = DteBuilder::buildFactCombustible(
            '12345678', 'SELLER', 'ADDR',
            $this->getBuyer(), $this->getFuelItems(),
            tipoFrase: '1', escenario: '1'
        );
        $pairs = $this->getFrasesFromPayload($payload);
        $this->assertSame([['1', '1']], $pairs, 'The SDK must never add frases on its own');
    }

    public function testBuildFactCombustibleExplicitFrasesArePassedThrough(): void
    {
        // The SAT fuel subsidy ended: emitters still dispatching subsidised inventory
        // must be able to send 9/18 and 9/19 by passing them explicitly.
        $payload = DteBuilder::buildFactCombustible(
            '12345678', 'SELLER', 'ADDR',
            $this->getBuyer(), $this->getFuelItems(),
            frases: [
                ['tipo_frase' => '1', 'escenario' => '1'],
                ['tipo_frase' => '9', 'escenario' => '18'],
                ['tipo_frase' => '9', 'escenario' => '19'],
            ]
        );
        $ai = $payload['Seller']['AdditionlInfo'] ?? [];
        $this->assertSame(
            [['1', '1'], ['9', '18'], ['9', '19']],
            $this->getFrasesFromPayload($payload)
        );
        // Data must be the 1-based frase group index so the API creates separate <dte:Frase> elements
        for ($i = 0; $i < count($ai); $i++) {
            $expectedData = (string)(intdiv($i, 2) + 1);
            $this->assertSame($expectedData, $ai[$i]['Data'], "ai[$i]['Data'] must equal frase group index");
        }
    }

    public function testFuelFrasesMutualExclusivityRaises(): void
    {
        $this->expectException(DigifactValidationException::class);
        DteBuilder::buildFactCombustible(
            '12345678', 'TEST', 'CALLE',
            $this->getBuyer(), $this->getFuelItems(),
            'GEN', '1', null, null,
            [['tipo_frase' => '1', 'escenario' => '1']]
        );
    }


    public function testLogin(): void
    {
        $client = $this->requireClient();
        $method = new \ReflectionMethod($client, 'login');
        $method->setAccessible(true);
        $token = $method->invoke($client);
        $this->assertNotEmpty($token);
    }

    public function testLookupNit(): void
    {
        $client = $this->requireClient();
        $info = $client->lookupNit('77454820');
        $this->assertNotEmpty($info['name']);
        echo "\n  NIT name: " . $info['name'];
    }

    /**
     * A CUI identifies a real person and SAT returns their name, so no DPI is
     * hardcoded here. Set DIGIFACT_TEST_CUI to exercise the CUI paths.
     */
    private function requireTestCui(): string
    {
        $cui = getenv('DIGIFACT_TEST_CUI') ?: '';
        if (!$cui) {
            $this->markTestSkipped('Set DIGIFACT_TEST_CUI to run CUI integration tests');
        }
        return $cui;
    }

    public function testLookupCui(): void
    {
        $client = $this->requireClient();
        $cui = $this->requireTestCui();
        $info = $client->lookupCui($cui);
        $this->assertNotEmpty($info['name']);
        // SAT's comma stays; only the stray " ," spacing is tidied away.
        $this->assertStringNotContainsString(' ,', $info['name']);
        $this->assertSame(preg_replace('/\D/', '', $cui), $info['cui']);
        // The name is deliberately not echoed — it is real personal data.
        echo "\n  CUI status: {$info['status']}";
    }

    public function testFactCf(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('CF', [
            ['description' => 'Consultoría PHP SDK', 'qty' => 1, 'price' => 100.00],
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT CF auth: " . $result->authNumber;
    }

    public function testFactNit(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('77454820', [
            ['description' => 'Laptop', 'qty' => 1, 'price' => 5000.00, 'type' => 'Bien'],
            ['description' => 'Soporte', 'qty' => 1, 'price' => 500.00],
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT NIT auth: " . $result->authNumber;
    }

    public function testFactCui(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice(
            ['taxid' => '3730617490101', 'type' => 'CUI', 'name' => 'Julio Cifuentes'],
            [['description' => 'Producto', 'qty' => 2, 'price' => 50.00, 'type' => 'Bien']]
        );
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT CUI auth: " . $result->authNumber;
    }

    public function testFactCuiWithoutNameResolvesIt(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice(
            ['taxid' => $this->requireTestCui(), 'type' => 'CUI'],
            [['description' => 'Producto', 'qty' => 1, 'price' => 75.00, 'type' => 'Bien']]
        );
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT CUI (nombre auto) auth: " . $result->authNumber;
    }

    public function testFactCuiAsPlainString(): void
    {
        $client = $this->requireClient();
        // 13 digits → resolved as a CUI, not a NIT.
        $result = $client->invoice($this->requireTestCui(), [
            ['description' => 'Producto', 'qty' => 1, 'price' => 25.00, 'type' => 'Bien'],
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT CUI (string) auth: " . $result->authNumber;
    }

    public function testFcam(): void
    {
        $client = $this->requireClient();
        [, , $dateOnly] = TaxHelper::gtNow();
        $result = $client->invoice('77454820', [
            ['description' => 'Servicio FCAM', 'qty' => 1, 'price' => 30.00],
        ], [
            'doc_type'      => 'FCAM',
            'payment_terms' => [['date' => $dateOnly, 'amount' => 30.00]],
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FCAM auth: " . $result->authNumber;
    }

    public function testNdebAndNcre(): void
    {
        $client = $this->requireClient();
        [, , $dateOnly] = TaxHelper::gtNow();

        // First emit FCAM as origin
        try {
            $fcam = $client->invoice('77454820', [
                ['description' => 'Origen FCAM', 'qty' => 1, 'price' => 50.00],
            ], [
                'doc_type'      => 'FCAM',
                'payment_terms' => [['date' => $dateOnly, 'amount' => 50.00]],
            ]);
        } catch (DigifactException $e) {
            $this->markTestSkipped("FCAM failed: {$e->getMessage()}");
        }

        $origin = [
            'auth_number' => $fcam->authNumber,
            'date'        => $dateOnly,
            'series'      => $fcam->series,
            'number'      => $fcam->number,
        ];

        // NDEB
        $ndeb = $client->debitNote('77454820', [
            ['description' => 'Cargo NDEB', 'qty' => 1, 'price' => 19.00, 'type' => 'Bien'],
        ], $origin, 'Cargo de prueba');
        $this->assertNotEmpty($ndeb->authNumber);
        echo "\n  NDEB auth: " . $ndeb->authNumber;

        // NCRE
        $ncre = $client->creditNote('77454820', [
            ['description' => 'Devolución NCRE', 'qty' => 1, 'price' => 10.00],
        ], $origin, 'Producto defectuoso');
        $this->assertNotEmpty($ncre->authNumber);
        echo "\n  NCRE auth: " . $ncre->authNumber;
    }

    public function testNabn(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('77454820', [
            ['description' => 'RETENEDOR BLANCO', 'qty' => 1, 'price' => 100.00, 'type' => 'Bien'],
        ], ['doc_type' => 'NABN']);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  NABN auth: " . $result->authNumber;
    }

    public function testFesp(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('10001794', [
            ['description' => 'Alquiler equipo', 'qty' => 1, 'price' => 2500.00, 'type' => 'Bien'],
        ], ['doc_type' => 'FESP']);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FESP auth: " . $result->authNumber;
    }

    public function testRdon(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('77454820', [
            ['description' => 'Donación', 'qty' => 1, 'price' => 50.00, 'type' => 'Bien'],
        ], ['doc_type' => 'RDON', 'tipo_personeria' => '719']);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  RDON auth: " . $result->authNumber;
    }

    public function testReci(): void
    {
        $client = $this->requireClient();
        $result = $client->invoice('77454820', [
            ['description' => 'Pago universitario', 'qty' => 1, 'price' => 250.00, 'type' => 'Bien'],
        ], ['doc_type' => 'RECI']);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  RECI auth: " . $result->authNumber;
    }

    public function testEmitNev(): void
    {
        $result = $this->requireClient()->deliveryNote('77454820', [
            ['description' => 'Caja de producto', 'qty' => 2, 'price' => 100.00],
        ], [
            'carrier_id' => '77454820',
            'carrier_id_type' => 'NIT',
            'carrier_name' => 'TRANSPORTES DEMO',
            'plate' => 'C123BCD',
            'origin_address' => 'BODEGA ZONA 12, GUATEMALA',
            'consignee_id' => '77454820',
            'consignee_name' => 'CONSIGNATARIO DEMO',
            'destination_address' => 'ZONA 10, GUATEMALA',
            'reason' => 'Traslado entre bodegas',
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  NEV auth: " . $result->authNumber;
    }

    public function testCancelAndNcredTotal(): void
    {
        $client = $this->requireClient();

        try {
            $fact = $client->invoice('CF', [
                ['description' => 'Factura para anular', 'qty' => 1, 'price' => 50.00],
            ]);
        } catch (DigifactException $e) {
            $this->markTestSkipped("FACT CF failed: {$e->getMessage()}");
        }

        $issueDateTime = $fact->issueDateTime;

        $factToCredit = $client->invoice('77454820', [
            ['description' => 'Factura para acreditar', 'qty' => 1, 'price' => 50.00],
        ]);
        $ncredResult = $client->creditNoteTotal(
            $factToCredit->authNumber,
            $factToCredit->issueDateTime,
            'Nota de crédito total de prueba'
        );
        $this->assertNotEmpty($ncredResult['authNumber']);

        try {
            $cancelResult = $client->cancel($fact->authNumber, 'CF', $issueDateTime, 'Anulación de prueba automática');
        } catch (DigifactException $e) {
            if ($this->isSatCancelOutage($e)) {
                $this->markTestSkipped(self::CANCEL_SAT_SKIP);
            }
            throw $e;
        }
        $this->assertIsArray($cancelResult);

        echo "\n  cancel result code: " . ($cancelResult['code'] ?? 'n/a');
    }

    public function testGetDte(): void
    {
        $client = $this->requireClient();

        try {
            $fact = $client->invoice('CF', [
                ['description' => 'Consulta DTE', 'qty' => 1, 'price' => 10.00],
            ]);
        } catch (DigifactException $e) {
            $this->markTestSkipped("FACT CF failed: {$e->getMessage()}");
        }

        $doc = $client->getDte($fact->authNumber);
        $this->assertIsArray($doc);

        $info = $client->getDteInfo($fact->authNumber);
        $this->assertIsArray($info);
    }

    public function testFuelInvoice(): void
    {
        $client = $this->requireClient();
        $result = $client->fuelInvoice('CF', [
            ['description' => 'GASOLINA SUPER',    'qty' => 1, 'price' => 30.00, 'petroleo_code' => '18', 'type' => 'Bien'],
            ['description' => 'GASOLINA REGULAR',  'qty' => 1, 'price' => 28.00, 'petroleo_code' => '21', 'type' => 'Bien'],
            ['description' => 'FILTRO DE ACEITE',  'qty' => 1, 'price' => 45.00, 'type' => 'Bien'],
        ]);
        $this->assertNotEmpty($result->authNumber);
        echo "\n  FACT Combustible auth: " . $result->authNumber;
    }
}
